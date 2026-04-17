const express = require('express')
const cors    = require('cors')
const { v4: uuid } = require('uuid')

const app  = express()
const PORT = process.env.PORT || 3001

// Admin key for internal API (same as your license server)
const ADMIN_KEY = process.env.ADMIN_KEY || 'mailflow-admin-2026'

// ── In-memory store (Railway restarts reset this — use SQLite for persistence) ──
// We use SQLite if available, otherwise memory
let db = null
try {
  const Database = require('better-sqlite3')
  db = new Database(process.env.DB_PATH || './tracking.db')
  db.exec(`
    CREATE TABLE IF NOT EXISTS opens (
      id          TEXT PRIMARY KEY,
      job_id      TEXT NOT NULL,
      campaign_id TEXT NOT NULL,
      email       TEXT,
      opened_at   TEXT NOT NULL,
      ip          TEXT,
      user_agent  TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_opens_job      ON opens(job_id);
    CREATE INDEX IF NOT EXISTS idx_opens_campaign ON opens(campaign_id);

    CREATE TABLE IF NOT EXISTS jobs (
      id          TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL,
      email       TEXT NOT NULL,
      registered_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_jobs_campaign ON jobs(campaign_id);

    CREATE TABLE IF NOT EXISTS campaigns (
      id         TEXT PRIMARY KEY,
      open_count INTEGER DEFAULT 0
    );
  `)
  console.log('[DB] SQLite initialized')
} catch (err) {
  console.error('[DB] SQLite not available, using in-memory:', err.message)
}

// In-memory fallback
const memOpens    = new Map() // jobId -> { email, campaignId, openedAt }
const memJobs     = new Map() // jobId -> { email, campaignId }
const memCampaigns = new Map() // campaignId -> openCount

app.use(cors())
app.use(express.json())

// 1x1 transparent GIF
const PIXEL = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64'
)

const NO_CACHE = {
  'Content-Type':                'image/gif',
  'Cache-Control':               'no-cache, no-store, must-revalidate, private',
  'Pragma':                      'no-cache',
  'Expires':                     '0',
  'X-Content-Type-Options':      'nosniff',
  'Access-Control-Allow-Origin': '*',
}

// ── TRACKING PIXEL ENDPOINT ──────────────────────────────────────────────────
app.get('/track/open/:jobId', (req, res) => {
  // Respond immediately — don't block on DB
  res.writeHead(200, { ...NO_CACHE, 'Content-Length': PIXEL.length })
  res.end(PIXEL)

  // Process asynchronously
  setImmediate(() => {
    const { jobId } = req.params
    const ip        = req.headers['x-forwarded-for'] || req.socket.remoteAddress
    const ua        = req.headers['user-agent'] || ''

    recordOpen(jobId, ip, ua)
  })
})

function recordOpen(jobId, ip, ua) {
  const now = new Date().toISOString()

  if (db) {
    try {
      // Check duplicate
      const existing = db.prepare('SELECT id FROM opens WHERE job_id = ?').get(jobId)
      if (existing) {
        console.log(`[Tracking] Duplicate ignored: ${jobId}`)
        return
      }

      // Get job info
      const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId)
      const email      = job?.email || 'unknown'
      const campaignId = job?.campaign_id || 'unknown'

      // Record open
      db.prepare(`
        INSERT INTO opens (id, job_id, campaign_id, email, opened_at, ip, user_agent)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(uuid(), jobId, campaignId, email, now, ip, ua)

      // Increment campaign count
      db.prepare(`
        INSERT INTO campaigns (id, open_count) VALUES (?, 1)
        ON CONFLICT(id) DO UPDATE SET open_count = open_count + 1
      `).run(campaignId)

      console.log(`[Tracking] ✅ Open: ${email} | campaign: ${campaignId}`)
    } catch (err) {
      console.error('[Tracking] DB error:', err.message)
    }
  } else {
    // Memory fallback
    if (memOpens.has(jobId)) return
    const job = memJobs.get(jobId)
    memOpens.set(jobId, { email: job?.email || 'unknown', campaignId: job?.campaign_id || 'unknown', openedAt: now, ip, ua })
    if (job?.campaign_id) {
      memCampaigns.set(job.campaign_id, (memCampaigns.get(job.campaign_id) || 0) + 1)
    }
    console.log(`[Tracking] ✅ Open recorded (memory): ${jobId}`)
  }
}

// ── INTERNAL API — called by desktop app ────────────────────────────────────

function requireAdmin(req, res) {
  const key = req.headers['x-admin-key']
  if (key !== ADMIN_KEY) {
    res.status(401).json({ error: 'Unauthorized' })
    return false
  }
  return true
}

// Register a batch of jobs (called when campaign starts sending)
app.post('/api/jobs/register', (req, res) => {
  if (!requireAdmin(req, res)) return

  const { jobs } = req.body // [{ id, campaignId, email }]
  if (!Array.isArray(jobs) || jobs.length === 0) {
    return res.json({ success: true, registered: 0 })
  }

  let registered = 0
  if (db) {
    const insert = db.prepare(`
      INSERT OR IGNORE INTO jobs (id, campaign_id, email, registered_at)
      VALUES (?, ?, ?, datetime('now'))
    `)
    const insertMany = db.transaction((jobs) => {
      for (const j of jobs) {
        insert.run(j.id, j.campaignId, j.email)
        registered++
      }
    })
    insertMany(jobs)
  } else {
    for (const j of jobs) {
      memJobs.set(j.id, { campaign_id: j.campaignId, email: j.email })
      registered++
    }
  }

  console.log(`[API] Registered ${registered} jobs`)
  res.json({ success: true, registered })
})

// Get openers for a campaign
app.get('/api/campaign/:campaignId/openers', (req, res) => {
  if (!requireAdmin(req, res)) return

  const { campaignId } = req.params

  if (db) {
    const openers = db.prepare(`
      SELECT DISTINCT email, opened_at, ip
      FROM opens
      WHERE campaign_id = ?
      ORDER BY opened_at DESC
    `).all(campaignId)

    const campaign = db.prepare('SELECT open_count FROM campaigns WHERE id = ?').get(campaignId)

    res.json({
      success:   true,
      campaignId,
      openCount: campaign?.open_count || 0,
      openers,
    })
  } else {
    const openers = [...memOpens.values()]
      .filter(o => o.campaignId === campaignId)
      .map(o => ({ email: o.email, opened_at: o.openedAt, ip: o.ip }))

    res.json({
      success:   true,
      campaignId,
      openCount: memCampaigns.get(campaignId) || 0,
      openers,
    })
  }
})

// Get open count for multiple campaigns at once
app.post('/api/campaigns/opens', (req, res) => {
  if (!requireAdmin(req, res)) return

  const { campaignIds } = req.body
  if (!Array.isArray(campaignIds)) return res.json({ success: true, data: {} })

  const data = {}

  if (db) {
    for (const id of campaignIds) {
      const row = db.prepare('SELECT open_count FROM campaigns WHERE id = ?').get(id)
      data[id] = row?.open_count || 0
    }
  } else {
    for (const id of campaignIds) {
      data[id] = memCampaigns.get(id) || 0
    }
  }

  res.json({ success: true, data })
})

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', time: new Date().toISOString(), db: db ? 'sqlite' : 'memory' })
})

app.get('/', (req, res) => {
  res.json({ service: 'Mailflow Tracking Server', version: '1.0.0' })
})

app.listen(PORT, () => {
  console.log(`[Mailflow Tracking] Server running on port ${PORT}`)
})
