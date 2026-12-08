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
const TOKEN_FILE = path.join(__dirname, 'tiktok_auth.json');

function loadSchedules() {
    if (!fs.existsSync(DB_FILE)) return [];
    return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
}
function saveSchedules(data) {
    fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

function loadAuth() {
    if (!fs.existsSync(TOKEN_FILE)) return {};
    return JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
}
function saveAuth(data) {
    fs.writeFileSync(TOKEN_FILE, JSON.stringify(data, null, 2));
}

async function refreshTikTokToken(clientKey, clientSecret, refreshToken) {
    const params = new URLSearchParams();
    params.append('client_key', clientKey);
    params.append('client_secret', clientSecret);
    params.append('grant_type', 'refresh_token');
    params.append('refresh_token', refreshToken);

    const res = await axios.post('https://open.tiktokapis.com/v2/oauth/token/', params.toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
    });

    if (res.data && res.data.access_token) {
        const updatedAuth = {
            clientKey,
            clientSecret,
            accessToken: res.data.access_token,
            refreshToken: res.data.refresh_token || refreshToken,
            updatedAt: Date.now()
        };
        saveAuth(updatedAuth);
        return updatedAuth.accessToken;
    }
    throw new Error(res.data?.error_description || 'Token အလိုအလျှောက် သက်တမ်းတိုး၍ မရပါ။');
}

app.post('/api/exchange-code', async (req, res) => {
    try {
        const { code, clientKey, clientSecret, redirectUri } = req.body;
        if (!code || !clientKey || !clientSecret) {
            return res.status(400).json({ success: false, error: 'Code, Client Key သို့မဟုတ် Client Secret မပြည့်စုံပါ။' });
        }

        const params = new URLSearchParams();
        params.append('client_key', clientKey);
        params.append('client_secret', clientSecret);
        params.append('code', code);
        params.append('grant_type', 'authorization_code');
        params.append('redirect_uri', redirectUri);

        const tokenRes = await axios.post('https://open.tiktokapis.com/v2/oauth/token/', params.toString(), {
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
        });

        if (tokenRes.data && tokenRes.data.access_token) {
            const authData = {
                clientKey,
                clientSecret,
                accessToken: tokenRes.data.access_token,
                refreshToken: tokenRes.data.refresh_token || '',
                updatedAt: Date.now()
            };
            saveAuth(authData);
            return res.json({ success: true, auth: authData });
        } else {
            return res.status(400).json({
                success: false,
                error: tokenRes.data?.error_description || tokenRes.data?.message || 'Token ထုတ်ယူ၍ မရပါ။'
            });
        }
    } catch (err) {
        res.status(500).json({
            success: false,
            error: err.response?.data?.error_description || err.response?.data?.message || err.message
        });
    }
});

app.get('/api/auth-status', (req, res) => {
    const auth = loadAuth();
    res.json({
        hasToken: !!auth.accessToken,
        accessToken: auth.accessToken || '',
        refreshToken: auth.refreshToken || '',
        clientKey: auth.clientKey || '',
        clientSecret: auth.clientSecret || ''
    });
});

app.get('/', (req, res) => {
    const indexPath = path.join(__dirname, 'index.html');
    if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
    } else {
        res.send('🚀 TikTok 24/7 Cloud Auto-Poster Server is Running!');
    }
});

async function publishVideoToTikTokAPI(task) {
    const savedAuth = loadAuth();
    let activeToken = task.accessToken || savedAuth.accessToken;
    const clientKey = task.clientKey || savedAuth.clientKey;
    const clientSecret = task.clientSecret || savedAuth.clientSecret;
    const refreshToken = task.refreshToken || savedAuth.refreshToken;

    if (!activeToken && (!clientKey || !clientSecret || !refreshToken)) {
        throw new Error("TikTok Access Token သို့မဟုတ် Refresh Token မရှိသေးပါ။");
    }

    const attemptUpload = async (tokenToUse) => {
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
                    'Authorization': `Bearer ${tokenToUse}`,
                    'Content-Type': 'application/json; charset=UTF-8'
                }
            }
        );

        if (initRes.data.error && initRes.data.error.code !== 'ok') {
            throw new Error(`${initRes.data.error.code}: ${initRes.data.error.message}`);
        }

        const uploadUrl = initRes.data.data.upload_url;
        const videoBuffer = fs.readFileSync(task.filePath);

        await axios.put(uploadUrl, videoBuffer, {
            headers: {
                'Content-Type': 'video/mp4',
                'Content-Range': `bytes 0-${task.fileSize - 1}/${task.fileSize}`
            }
        });
    };

    try {
        await attemptUpload(activeToken);
        return true;
    } catch (err) {
        const errMsg = err.response?.data?.error?.message || err.response?.data?.message || err.message || '';
        if ((errMsg.toLowerCase().includes('token') || err.response?.status === 401) && clientKey && clientSecret && refreshToken) {
            try {
                const newToken = await refreshTikTokToken(clientKey, clientSecret, refreshToken);
                await attemptUpload(newToken);
                return true;
            } catch (refreshErr) {
                throw new Error(`Auto-Refresh Failed: ${refreshErr.message}`);
            }
        }
        throw new Error(errMsg);
    }
}

app.post('/api/schedule-video', upload.single('video'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, error: 'Video ဖိုင် မပါဝင်ပါ။' });
        }
        const { caption, privacy, username, accessToken, refreshToken, clientKey, clientSecret, scheduledAt } = req.body;
        
        if (accessToken || refreshToken) {
            saveAuth({ accessToken, refreshToken, clientKey, clientSecret, updatedAt: Date.now() });
        }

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
            refreshToken,
            clientKey,
            clientSecret,
            scheduledAt,
            scheduledDisplay: new Date(scheduledAt).toLocaleString(),
            status: 'SCHEDULED',
            errorMsg: ''
        };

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

app.get('/api/schedules', (req, res) => {
    res.json(loadSchedules());
});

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
