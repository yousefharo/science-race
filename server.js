const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

app.use(express.static(path.join(__dirname, 'public')));

// ====== ROOMS STATE ======
const rooms = {};
// rooms[code] = {
//   code, teacherSocket, questions, players[], started,
//   currentQ, finished[], questionTimeout
// }

function genCode() {
  return Math.floor(1000 + Math.random() * 9000).toString();
}

io.on('connection', (socket) => {
  console.log('🔌 Connected:', socket.id);

  // ====== TEACHER: CREATE ROOM ======
  socket.on('createRoom', () => {
    // Remove old room if teacher reconnects
    if (socket.roomCode && rooms[socket.roomCode]) {
      delete rooms[socket.roomCode];
    }
    const code = genCode();
    rooms[code] = {
      code,
      teacherSocket: socket.id,
      questions: [],
      players: [],
      started: false,
      currentQ: 0,
      finished: [],
      questionTimeout: null,
    };
    socket.join(code);
    socket.roomCode = code;
    socket.isTeacher = true;
    socket.emit('roomCreated', code);
    console.log(`📋 Room created: ${code}`);
  });

  // ====== TEACHER: UPDATE QUESTIONS ======
  socket.on('updateQuestions', (questions) => {
    const room = rooms[socket.roomCode];
    if (room) room.questions = questions;
  });

  // ====== TEACHER: START GAME ======
  socket.on('startGame', () => {
    const room = rooms[socket.roomCode];
    if (!room) { socket.emit('gameError', 'Room not found'); return; }
    if (!room.questions.length) { socket.emit('gameError', 'No questions added'); return; }
    if (room.started) return;

    room.started = true;
    room.currentQ = 0;
    room.finished = [];
    room.players.forEach(p => {
      p.score = 0;
      p.position = 5;
      p.finished = false;
      p.answeredCurrent = false;
    });

    io.to(room.code).emit('gameStarted', { players: room.players });
    console.log(`🚀 Game started in room ${room.code} with ${room.players.length} players`);

    // Start continuous movement ticks
    startMovementTicks(room.code);

    setTimeout(() => sendQuestion(room.code), 1000);
  });

  // ====== STUDENT: JOIN ROOM ======
  socket.on('joinRoom', ({ code, name, base, hat, glasses, extra, color }) => {
    const room = rooms[code];
    if (!room) { socket.emit('joinError', 'wrongCode'); return; }
    if (room.started) { socket.emit('joinError', 'gameStarted'); return; }
    if (room.players.find(p => p.id === socket.id)) return;

    const player = {
      id: socket.id,
      name, base, hat, glasses, extra, color,
      score: 0, position: 5, finished: false, answeredCurrent: false
    };
    room.players.push(player);
    socket.join(code);
    socket.roomCode = code;
    socket.playerName = name;

    socket.emit('joinedRoom', { code, players: room.players });
    io.to(room.teacherSocket).emit('playerJoined', room.players);
    io.to(code).emit('playersUpdated', room.players);
    console.log(`👤 ${name} joined room ${code}`);
  });

  // ====== STUDENT: ANSWER ======
  socket.on('submitAnswer', ({ answer }) => {
    const room = rooms[socket.roomCode];
    if (!room || !room.started) return;

    const q = room.questions[room.currentQ - 1];
    if (!q) return;

    const player = room.players.find(p => p.id === socket.id);
    if (!player || player.answeredCurrent) return;
    player.answeredCurrent = true;

    const isCorrect = answer === q.correct;

    // Sort players by position to determine rank
    const sortedByPos = [...room.players].sort((a, b) => b.position - a.position);
    const myRank = sortedByPos.findIndex(p => p.id === socket.id); // 0=leading

    if (isCorrect) {
      // Bonus decreases by rank — leader gets less bonus than last place
      const bonus = Math.max(8, 22 - myRank * 3);
      player.position = Math.min(100, player.position + bonus);
      player.score += 20;
    } else {
      player.position = Math.max(0, player.position - 6);
      player.score = Math.max(0, player.score - 5);
    }

    socket.emit('answerResult', {
      correct: isCorrect,
      correctAnswer: q.correct,
      score: player.score,
      position: player.position
    });

    // Broadcast updated positions
    io.to(room.code).emit('positionsUpdated', room.players);
  });

  // ====== DISCONNECT ======
  socket.on('disconnect', () => {
    const code = socket.roomCode;
    if (code && rooms[code]) {
      if (socket.isTeacher) {
        // Teacher left — notify students
        io.to(code).emit('teacherLeft');
        clearInterval(rooms[code].movementInterval);
        delete rooms[code];
      } else {
        rooms[code].players = rooms[code].players.filter(p => p.id !== socket.id);
        io.to(code).emit('playersUpdated', rooms[code].players);
      }
    }
    console.log('❌ Disconnected:', socket.id);
  });
});

// ====== CONTINUOUS MOVEMENT ======
const BASE_SPEED = 0.06; // % per tick (every 60ms)

function startMovementTicks(code) {
  const room = rooms[code];
  if (!room) return;
  clearInterval(room.movementInterval);
  room.movementInterval = setInterval(() => {
    if (!rooms[code]) { clearInterval(room.movementInterval); return; }
    let changed = false;
    room.players.forEach(p => {
      if (!p.finished) {
        p.position = Math.min(100, p.position + BASE_SPEED);
        if (p.position >= 100) { p.finished = true; p.finishTime = Date.now(); }
        changed = true;
      }
    });
    if (changed) {
      io.to(code).emit('positionsUpdated', room.players);
    }
  }, 60);
}

// ====== SEND QUESTION ======
function sendQuestion(code) {
  const room = rooms[code];
  if (!room) return;

  if (room.currentQ >= room.questions.length) {
    endGame(code);
    return;
  }

  const q = room.questions[room.currentQ];
  room.currentQ++;
  room.players.forEach(p => p.answeredCurrent = false);

  const shuffled = [...q.answers].sort(() => Math.random() - 0.5);

  io.to(code).emit('newQuestion', {
    question: q.q,
    answers: shuffled,
    number: room.currentQ,
    total: room.questions.length,
  });

  console.log(`❓ Q${room.currentQ} sent to room ${code}`);

  // Auto-advance after 16 seconds if not all answered
  if (room.questionTimeout) clearTimeout(room.questionTimeout);
  room.questionTimeout = setTimeout(() => {
    if (rooms[code]) {
      io.to(code).emit('questionTimeUp');
      setTimeout(() => sendQuestion(code), 1000);
    }
  }, 16000);
}

// ====== END GAME ======
function endGame(code) {
  const room = rooms[code];
  if (!room) return;
  clearInterval(room.movementInterval);
  if (room.questionTimeout) clearTimeout(room.questionTimeout);

  const sorted = [...room.players].sort((a, b) => b.position - a.position || b.score - a.score);
  io.to(code).emit('gameOver', sorted);
  console.log(`🏁 Game over in room ${code}`);
  // Keep room alive for 5 min then clean up
  setTimeout(() => { delete rooms[code]; }, 5 * 60 * 1000);
}

// ====== START SERVER ======
const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`✅ Science Race server running on port ${PORT}`);
});
