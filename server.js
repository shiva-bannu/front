const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const cors = require('cors');
const axios = require('axios');
require('dotenv').config();

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
  cors: {
    origin: process.env.FRONTEND_URL || "http://localhost:3000",
    methods: ["GET", "POST"]
  }
});

app.use(cors());
app.use(express.json());

const rooms = new Map();

app.post('/generate-quiz', async (req, res) => {
  const { topic } = req.body;
  try {
    const response = await axios.post(
      `https://generativelanguage.googleapis.com/v1/models/gemini-1.5-flash:generateContent?key=${process.env.GEMINI_API_KEY}`,
      {
        contents: [
          {
            parts: [
              {
                text: `Generate 5 MCQs on the topic "${topic}". Each must have: question, 4 options (A, B, C, D), correct answer, and a short explanation. Format the result as a JSON array of objects like this:
[
  {
    "question": "...",
    "options": ["A", "B", "C", "D"],
    "answer": "A",
    "explanation": "..."
  }
]`
              }
            ]
          }
        ]
      },
      {
        headers: {
          'Content-Type': 'application/json'
        }
      }
    );

    let result = response.data.candidates?.[0]?.content?.parts?.[0]?.text || "";
    result = result.replace(/```json|```/g, "").trim();
    console.log("Gemini raw response:\n", result);


    try {
      const parsed = JSON.parse(result);
      return res.json({ quiz: parsed });
    } catch (e) {
      console.error("❌ JSON Parse Failed:", e.message);
      return res.status(500).json({ error: "Gemini returned invalid JSON" });
    }
  } catch (error) {
    console.error('Gemini API Error:', error.response?.data || error.message);
    return res.status(500).json({ error: 'Failed to generate quiz' });
  }
});

app.post('/create-room', (req, res) => {
  const { hostName, topic, quiz } = req.body;
  const roomCode = Math.random().toString(36).substr(2, 6).toUpperCase();

  rooms.set(roomCode, {
    host: hostName,
    topic,
    quiz,
    players: [],
    status: 'waiting',
    currentQuestion: 0,
    scores: new Map(),
    answersReceived: new Set()
  });

  res.json({ roomCode });
});

io.on('connection', (socket) => {
  console.log('User connected:', socket.id);

  socket.on('join-room', ({ roomCode, playerName, isHost }) => {
    const room = rooms.get(roomCode);
    if (!room) {
      socket.emit('error', 'Room not found');
      return;
    }

    socket.join(roomCode);
    socket.roomCode = roomCode;
    socket.playerName = playerName;
    socket.isHost = isHost;

    if (!isHost) {
      room.players.push({ id: socket.id, name: playerName });
      room.scores.set(socket.id, 0);
    }

    io.to(roomCode).emit('player-joined', {
      players: room.players,
      host: room.host
    });
  });

  socket.on('start-quiz', () => {
    const room = rooms.get(socket.roomCode);
    if (!room || !socket.isHost) return;

    room.status = 'active';
    room.currentQuestion = 0;

    startQuestion(socket.roomCode);
  });

  socket.on('submit-answer', ({ answer, questionIndex, playerName }) => {
    const room = rooms.get(socket.roomCode);
    if (!room || room.status !== 'active') return;

    if (!room.answersReceived) room.answersReceived = new Set();
    room.answersReceived.add(playerName);

    io.to(socket.roomCode).emit('answer-received', { playerName });

    const correctAnswer = room.quiz[questionIndex].answer;
    if (answer === correctAnswer) {
      const currentScore = room.scores.get(socket.id) || 0;
      room.scores.set(socket.id, currentScore + 10);
    }

    // Optional: show host current progress
    const answeredCount = room.answersReceived.size;
    const totalPlayers = room.players.length;
    io.to(socket.roomCode).emit('host-progress', {
      answeredCount,
      totalPlayers
    });
  });

  socket.on('disconnect', () => {
    if (socket.roomCode) {
      const room = rooms.get(socket.roomCode);
      if (room) {
        room.players = room.players.filter(p => p.id !== socket.id);
        room.scores.delete(socket.id);
        io.to(socket.roomCode).emit('player-left', {
          players: room.players
        });
      }
    }
  });
});

function startQuestion(roomCode) {
  const room = rooms.get(roomCode);
  if (!room) return;

  const question = room.quiz[room.currentQuestion];
  room.answersReceived = new Set();

  io.to(roomCode).emit('question-start', {
    question: question.question,
    options: question.options,
    questionIndex: room.currentQuestion,
    totalQuestions: room.quiz.length
  });

  setTimeout(() => {
    io.to(roomCode).emit('question-end', {
      correctAnswer: question.answer,
      explanation: question.explanation
    });

    setTimeout(() => {
      room.currentQuestion++;
      if (room.currentQuestion < room.quiz.length) {
        startQuestion(roomCode);
      } else {
        endQuiz(roomCode);
      }
    }, 3000);
  }, 10000);
}

function endQuiz(roomCode) {
  const room = rooms.get(roomCode);
  if (!room) return;

  room.status = 'finished';

  const leaderboard = room.players.map(player => ({
    name: player.name,
    score: room.scores.get(player.id) || 0
  })).sort((a, b) => b.score - a.score);

  io.to(roomCode).emit('quiz-end', { leaderboard });
}

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
