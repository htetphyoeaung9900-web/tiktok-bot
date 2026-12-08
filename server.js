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
    filename: (req, file, cb) => cb(null, `${Date.now()}-${file.originalname}`)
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
    const indexPath = path.join(__dirname, 'index.html');
    if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
    } else {
        res.send('🚀 TikTok 24/7 Cloud Auto-Poster Server is Running!');
    }
});

// TikTok Content Posting API v2 သို့ တိုက်ရိုက် Video တင်ပေးသည့် Function
async function publishVideoToTikTokAPI(task) {
    const activeToken = task.accessToken || "act.krPC8J5O3yxABuOpyv891nK81Rn5ZbjDD7v58tYaJGVIEeAeGISv4FD2ijiV!5354.s1";
    if (!activeToken) {
        throw new Error("TikTok Access Token မရှိသေးပါ။");
    }

    try {
        // Step A: Initialize Video Upload on TikTok API v2
        const initRes = await axios.post(
            'https://open.tiktokapis.com/v2/post/publish/video/init/',
            {
                post_info: {
                    title: task.caption,
                    privacy_level: task.privacy || 'SELF_ONLY',
                    disable_duet: false,
                    disable_comment: false,
                    disable_stitch: false
                },
                source_info: {
                    source: 'FILE_UPLOAD',
                    video_size: task.fileSize,
                    chunk_size: task.fileSize,
                    total_chunk_count: 1
                }
            },
            {
                headers: {
                    'Authorization': `Bearer ${activeToken}`,
                    'Content-Type': 'application/json; charset=UTF-8'
                }
            }
        );

        if (initRes.data.error && initRes.data.error.code !== 'ok') {
            throw new Error(`TikTok API Error: ${initRes.data.error.code} - ${initRes.data.error.message}`);
        }

        const uploadUrl = initRes.data.data.upload_url;
        const videoBuffer = fs.readFileSync(task.filePath);

        // Step B: Upload Video Binary to TikTok Upload URL
        await axios.put(uploadUrl, videoBuffer, {
            headers: {
                'Content-Type': 'video/mp4',
                'Content-Range': `bytes 0-${task.fileSize - 1}/${task.fileSize}`
            }
        });

        return true;
    } catch (err) {
        const apiErr = err.response?.data?.error?.message || err.response?.data?.message || err.message;
        throw new Error(apiErr);
    }
}

// 1. Website မှ Video နှင့် အချိန်သတ်မှတ်ချက်ကို လက်ခံသည့် API
app.post('/api/schedule-video', upload.single('video'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, error: 'Video ဖိုင် မပါဝင်ပါ။' });
        }
        const { caption, privacy, username, accessToken, scheduledAt } = req.body;
        const schedules = loadSchedules();

        const newTask = {
            id: Date.now(),
            fileName: req.file.originalname,
            filePath: req.file.path,
            fileSize: req.file.size,
            caption,
            privacy,
            username,
            accessToken,
            scheduledAt,
            scheduledDisplay: new Date(scheduledAt).toLocaleString(),
            status: 'SCHEDULED',
            errorMsg: ''
        };

        // ချက်ချင်း တင်မည် (သို့) အချိန်စေ့နေပြီးသား ဖြစ်ပါက တစ်ခါတည်း တင်မည်
        if (Date.now() >= new Date(scheduledAt).getTime() - 10000) {
            try {
                await publishVideoToTikTokAPI(newTask);
                newTask.status = 'PUBLISHED';
                newTask.publishedAt = new Date().toISOString();
                if (fs.existsSync(newTask.filePath)) fs.unlinkSync(newTask.filePath);
            } catch (pubErr) {
                newTask.status = 'FAILED';
                newTask.errorMsg = pubErr.message;
            }
        }

        schedules.unshift(newTask);
        saveSchedules(schedules);

        res.json({ success: true, task: newTask });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// 2. လက်ရှိ Queue စာရင်းကို ပြန်ကြည့်သည့် API
app.get('/api/schedules', (req, res) => {
    res.json(loadSchedules());
});

// 3. Cron Job (စက္ကန့် ၃၀ တိုင်း စစ်ဆေးမည်)
cron.schedule('*/30 * * * * *', async () => {
    const schedules = loadSchedules();
    const now = Date.now();
    let changed = false;

    for (let task of schedules) {
        if (task.status === 'SCHEDULED' && now >= new Date(task.scheduledAt).getTime()) {
            try {
                await publishVideoToTikTokAPI(task);
                task.status = 'PUBLISHED';
                task.publishedAt = new Date().toISOString();
                changed = true;
                if (fs.existsSync(task.filePath)) fs.unlinkSync(task.filePath);
            } catch (error) {
                task.status = 'FAILED';
                task.errorMsg = error.message;
                changed = true;
            }
        }
    }

    if (changed) saveSchedules(schedules);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`🚀 TikTok 24/7 Cloud Auto-Poster Server running on port ${PORT}`);
});
