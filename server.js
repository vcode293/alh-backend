require('dotenv').config();
const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const db = require('./database');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const TEACHER_PASSWORD = process.env.TEACHER_PASSWORD || 'changeme123';

// ---- File storage for uploaded videos ----
const UPLOAD_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR);

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => cb(null, Date.now() + '-' + file.originalname)
});
const upload = multer({ storage });

// ---- Helpers ----
function generateCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no confusing chars
  let code = '';
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}

function requireTeacher(req, res, next) {
  const password = req.headers['x-teacher-password'];
  if (password !== TEACHER_PASSWORD) {
    return res.status(401).json({ error: 'Invalid teacher password' });
  }
  next();
}

// ================== TEACHER ROUTES ==================

// Upload a new class video
app.post('/teacher/videos', requireTeacher, upload.single('video'), (req, res) => {
  const { title } = req.body;
  if (!title || !req.file) return res.status(400).json({ error: 'title and video file required' });

  const stmt = db.prepare('INSERT INTO videos (title, filename) VALUES (?, ?)');
  const result = stmt.run(title, req.file.filename);
  res.json({ id: result.lastInsertRowid, title, filename: req.file.filename });
});

// List all videos
app.get('/teacher/videos', requireTeacher, (req, res) => {
  const videos = db.prepare('SELECT id, title, created_at FROM videos ORDER BY id DESC').all();
  res.json(videos);
});

// Generate a one-time unique code for a video (student requested access)
app.post('/teacher/generate-code', requireTeacher, (req, res) => {
  const { videoId } = req.body;
  const video = db.prepare('SELECT * FROM videos WHERE id = ?').get(videoId);
  if (!video) return res.status(404).json({ error: 'Video not found' });

  let code;
  do {
    code = generateCode();
  } while (db.prepare('SELECT 1 FROM codes WHERE code = ?').get(code));

  db.prepare('INSERT INTO codes (code, video_id) VALUES (?, ?)').run(code, videoId);
  res.json({ code, videoTitle: video.title });
});

// ================== STUDENT ROUTES ==================

// Student redeems a code -> locks this device to that video permanently
app.post('/student/redeem', (req, res) => {
  const { code, deviceId } = req.body;
  if (!code || !deviceId) return res.status(400).json({ error: 'code and deviceId required' });

  const entry = db.prepare('SELECT * FROM codes WHERE code = ?').get(code.toUpperCase());
  if (!entry) return res.status(404).json({ error: 'Invalid code' });
  if (entry.used) return res.status(400).json({ error: 'Code already used' });

  db.prepare('UPDATE codes SET device_id = ?, used = 1 WHERE code = ?').run(deviceId, code.toUpperCase());
  const video = db.prepare('SELECT id, title FROM videos WHERE id = ?').get(entry.video_id);
  res.json({ success: true, video });
});

// List videos this device is authorized to watch
app.get('/student/my-videos', (req, res) => {
  const { deviceId } = req.query;
  if (!deviceId) return res.status(400).json({ error: 'deviceId required' });

  const videos = db.prepare(`
    SELECT v.id, v.title FROM videos v
    JOIN codes c ON c.video_id = v.id
    WHERE c.device_id = ? AND c.used = 1
  `).all(deviceId);
  res.json(videos);
});

// Stream a video - only if this deviceId is authorized for it (supports seeking)
app.get('/video/stream/:videoId', (req, res) => {
  const { deviceId } = req.query;
  const videoId = req.params.videoId;
  if (!deviceId) return res.status(400).json({ error: 'deviceId required' });

  const authorized = db.prepare(`
    SELECT 1 FROM codes WHERE video_id = ? AND device_id = ? AND used = 1
  `).get(videoId, deviceId);
  if (!authorized) return res.status(403).json({ error: 'This device is not authorized for this video' });

  const video = db.prepare('SELECT * FROM videos WHERE id = ?').get(videoId);
  if (!video) return res.status(404).json({ error: 'Video not found' });

  const filePath = path.join(UPLOAD_DIR, video.filename);
  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const range = req.headers.range;

  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
    const chunkSize = end - start + 1;
    const file = fs.createReadStream(filePath, { start, end });
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': 'video/mp4'
    });
    file.pipe(res);
  } else {
    res.writeHead(200, { 'Content-Length': fileSize, 'Content-Type': 'video/mp4' });
    fs.createReadStream(filePath).pipe(res);
  }
});

app.listen(PORT, () => console.log(`ALH backend running on port ${PORT}`));
