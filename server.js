const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
require('dotenv').config();

// নতুন প্যাকেজ
const mongoose = require('mongoose');
const axios = require('axios');

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

// ==========================================
// ১. MongoDB ডেটাবেস কানেকশন
// ==========================================
mongoose.connect(process.env.MONGO_URI)
    .then(() => console.log('✅ MongoDB ডেটাবেসের সাথে সফলভাবে কানেক্ট হয়েছে!'))
    .catch(err => console.error('❌ MongoDB কানেকশন এরর:', err));

// ==========================================
// ২. ইউজার ডেটা মডেল (আপনার লিড জেনারেশনের জন্য)
// ==========================================
const userSchema = new mongoose.Schema({
    name: String,
    phone: String,
    email: String,
    paymentStatus: { type: String, default: 'Pending' }, // 'Paid' হলে গেমে ঢুকতে পারবে
    score: { type: Number, default: 0 },
    joinedAt: { type: Date, default: Date.now }
});
const User = mongoose.model('User', userSchema);

// ==========================================
// ৩. গেমের রিয়েলটাইম লজিক (Socket.io)
// ==========================================
let currentQuizData = []; 
let players = {}; 

io.on('connection', (socket) => {
    console.log('একজন ডিভাইস কানেক্ট করেছে! আইডি:', socket.id);

    socket.on('join_game', (playerName) => {
        players[socket.id] = { id: socket.id, name: playerName, score: 0 };
        io.emit('update_leaderboard', Object.values(players));
    });

    socket.on('send_quiz_to_all', (quizData) => {
        currentQuizData = quizData; 
        io.emit('receive_quiz', quizData); 
    });

    socket.on('submit_answer', (data) => {
        if (!players[socket.id]) return;
        if (data.answer === currentQuizData[data.qIndex].answer) {
            players[socket.id].score += 10; 
        }
        io.emit('update_leaderboard', Object.values(players));
    });

    socket.on('disconnect', () => {
        if (players[socket.id]) {
            delete players[socket.id]; 
            io.emit('update_leaderboard', Object.values(players));
        }
    });
});

// ==========================================
// ৪. বিকাশ পেমেন্ট গেটওয়ে (bKash API)
// ==========================================
// বিকাশের আসল (Live) API URL
const BKASH_BASE_URL = 'https://tokenized.pay.bka.sh/v1.2.0-beta/tokenized/checkout';

// বিকাশ থেকে টোকেন নেওয়ার ফাংশন
const getBkashToken = async () => {
    try {
        console.log("বিকাশের কাছে টোকেন চাওয়া হচ্ছে...");
        const { data } = await axios.post(`${BKASH_BASE_URL}/token/grant`, {
            app_key: process.env.BKASH_APP_KEY,
            app_secret: process.env.BKASH_SECRET_KEY
        }, {
            headers: {
                "Content-Type": "application/json",
                "username": process.env.BKASH_USERNAME,
                "password": process.env.BKASH_PASSWORD
            }
        });
        
        // 🔴 ডিবাগিং: বিকাশ ঠিক কী উত্তর দিচ্ছে তা দেখার জন্য
        console.log("বিকাশ থেকে উত্তর এসেছে:", data);

        if (data.id_token) {
            console.log("✅ আসল টোকেন পাওয়া গেছে!");
            return data.id_token;
        } else {
            console.log("❌ বিকাশ টোকেন দেয়নি। কারণ:", data.statusMessage);
            return null;
        }
    } catch (error) {
        console.error("❌ সার্ভার এরর:", error.message);
        return null;
    }
};

// ১. পেমেন্ট তৈরি করার রুট
app.post('/api/create-payment', async (req, res) => {
    try {
        const { name, phone, email } = req.body;
        
        const newUser = new User({ name, phone, email, paymentStatus: 'Pending' });
        await newUser.save();

        const token = await getBkashToken();
        if (!token) return res.status(500).json({ error: "বিকাশ থেকে সঠিক টোকেন পাওয়া যায়নি" });

        const requestBody = {
            mode: "0011",
            payerReference: phone,
            callbackURL: `http://localhost:3000/api/bkash/callback?userId=${newUser._id}`, 
            amount: "1",
            currency: "BDT",
            intent: "sale",
            merchantInvoiceNumber: "Inv_" + Date.now()
        };

        const { data } = await axios.post(`${BKASH_BASE_URL}/create`, requestBody, {
            headers: {
                "Content-Type": "application/json",
                "Authorization": token,
                "X-APP-Key": process.env.BKASH_APP_KEY
            }
        });

        console.log("পেমেন্ট লিংক তৈরির উত্তর:", data);

        if (data && data.bkashURL) {
            res.json({ success: true, bkashURL: data.bkashURL });
        } else {
            res.status(500).json({ error: "বিকাশ পেমেন্ট লিংক দেয়নি: " + data.statusMessage });
        }

    } catch (error) {
        console.error("পেমেন্ট পেজ তৈরিতে সমস্যা:", error.response ? error.response.data : error.message);
        res.status(500).json({ error: "পেমেন্ট পেজ তৈরিতে সমস্যা!" });
    }
});

// ২. পেমেন্ট কনফার্মেশন রুট
app.get('/api/bkash/callback', async (req, res) => {
    const { paymentID, status, userId } = req.query;

    if (status === 'success') {
        try {
            const token = await getBkashToken();
            const { data } = await axios.post(`${BKASH_BASE_URL}/execute`, { paymentID }, {
                headers: {
                    "Content-Type": "application/json",
                    "Authorization": token,
                    "X-APP-Key": process.env.BKASH_APP_KEY
                }
            });

            if (data.statusCode === '0000') {
                await User.findByIdAndUpdate(userId, { paymentStatus: 'Paid' });
                res.send("<h1>পেমেন্ট সফল হয়েছে! আপনাকে গেমে নিয়ে যাওয়া হচ্ছে...</h1><script>setTimeout(()=>window.location.href='/?status=paid', 3000)</script>");
            } else {
                res.send(`<h1>পেমেন্ট ভেরিফাই করতে সমস্যা হয়েছে। এরর: ${data.statusMessage}</h1>`);
            }
        } catch (error) {
            res.send("<h1>সার্ভার এরর! পেমেন্ট এক্সিকিউট হয়নি।</h1>");
        }
    } else {
        res.send("<h1>পেমেন্ট ক্যানসেল করা হয়েছে!</h1>");
    }
});

// ==========================================
// ৫. মেইন পেজ (index.html) দেখানোর রুট
// ==========================================
app.get('/', (req, res) => {
    res.sendFile(__dirname + '/index.html');
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`সার্ভার এবং AI ব্রেইন চলছে http://localhost:${PORT} ঠিকানায়`);
});