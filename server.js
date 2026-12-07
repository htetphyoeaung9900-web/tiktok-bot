const express = require('express');
const cors = require('cors');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const cron = require('node-cron');
const axios = require('axios');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir);

const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => cb(null, Date.now() + '-' + file.originalname)
});
const upload = multer({ storage });

const DB_FILE = path.join(__dirname, 'schedules.json');
function loadSchedules() {
    if (!fs.existsSync(DB_FILE)) return [];
    return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
}
function saveSchedules(data) {
    fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

app.post('/api/schedule-video', upload.single('video'), (req, res) => {
    try {
        const { caption, privacy, username, accessToken, scheduledAt } = req.body;
        const schedules = loadSchedules();
        const newTask = {
            id: Date.now(),
            fileName: req.file.originalname,
            filePath: req.file.path,
            fileSize: req.file.size,
            caption, privacy, username, accessToken, scheduledAt,
            scheduledDisplay: new Date(scheduledAt).toLocaleString(),
            status: 'SCHEDULED'
        };
        schedules.unshift(newTask);
        saveSchedules(schedules);
        res.json({ success: true, task: newTask });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/schedules', (req, res) => {
    res.json(loadSchedules());
});

async function publishVideoToTikTokAPI(task) {
    if (!task.accessToken) return true;
    const initRes = await axios.post(
        'https://open.tiktokapis.com/v2/post/publish/video/init/',
        {
            post_info: {
                title: task.caption,
                privacy_level: task.privacy || 'PUBLIC_TO_EVERYONE'
            },
            source_info: {
                source: 'FILE_UPLOAD',
                video_size: task.fileSize,
                chunk_size: task.fileSize,
                total_chunk_count: 1
            }
        },
        { headers: { Authorization: 'Bearer ' + task.accessToken, 'Content-Type': 'application/json' } }
    );
    const videoBuffer = fs.readFileSync(task.filePath);
    await axios.put(initRes.data.data.upload_url, videoBuffer, {
        headers: { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-' + (task.fileSize - 1) + '/' + task.fileSize }
    });
    return true;
}

cron.schedule('*/30 * * * * *', async () => {
    const schedules = loadSchedules();
    const now = Date.now();
    let changed = false;
    for (let task of schedules) {
        if (task.status === 'SCHEDULED' && now >= new Date(task.scheduledAt).getTime()) {
            try {
                await publishVideoToTikTokAPI(task);
                task.status = 'PUBLISHED';
                changed = true;
                if (fs.existsSync(task.filePath)) fs.unlinkSync(task.filePath);
            } catch (e) { console.error(e.message); }
        }
    }
    if (changed) saveSchedules(schedules);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('Server running on port ' + PORT));