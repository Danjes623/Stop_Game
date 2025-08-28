// server.js - Servidor para el juego STOP
const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const path = require('path');
const os = require('os');

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    }
});

const PORT = process.env.PORT || 3000;

// Servir archivos estáticos
app.use(express.static(path.join(__dirname, 'public')));

// Estado del servidor
const gameRooms = new Map();
const playerSockets = new Map();

// Funciones auxiliares
function generateRoomCode() {
    return Math.floor(1000 + Math.random() * 9000).toString();
}

function generatePlayerId() {
    return 'player_' + Math.random().toString(36).substr(2, 9);
}

function getLocalIP() {
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
        for (const interface of interfaces[name]) {
            if (interface.family === 'IPv4' && !interface.internal) {
                return interface.address;
            }
        }
    }
    return 'localhost';
}

// Estructura de sala de juego
class GameRoom {
    constructor(hostSocket, settings) {
        this.code = generateRoomCode();
        this.host = hostSocket.id;
        this.players = new Map();
        this.settings = settings;
        this.gameState = {
            currentRound: 1,
            currentLetter: '',
            isPlaying: false,
            roundAnswers: new Map(),
            playerScores: new Map(),
            reviewPhase: false,
            reviewData: [],
            currentReview: 0
        };
        this.chatMessages = [];
        
        // Agregar el host como primer jugador
        this.addPlayer(hostSocket, settings.hostName, true);
    }

    addPlayer(socket, name, isHost = false) {
        const playerId = generatePlayerId();
        const player = {
            id: playerId,
            socketId: socket.id,
            name: name,
            isHost: isHost,
            score: 0,
            connected: true
        };
        
        this.players.set(playerId, player);
        this.gameState.playerScores.set(playerId, 0);
        playerSockets.set(socket.id, { playerId, roomCode: this.code });
        
        return player;
    }

    removePlayer(socketId) {
        for (const [playerId, player] of this.players) {
            if (player.socketId === socketId) {
                this.players.delete(playerId);
                this.gameState.playerScores.delete(playerId);
                playerSockets.delete(socketId);
                
                // Si era el host, asignar nuevo host
                if (player.isHost && this.players.size > 0) {
                    const newHost = this.players.values().next().value;
                    newHost.isHost = true;
                    this.host = newHost.socketId;
                    return { removedPlayer: player, newHost };
                }
                
                return { removedPlayer: player, newHost: null };
            }
        }
        return null;
    }

    getPlayersArray() {
        return Array.from(this.players.values());
    }

    addChatMessage(sender, message, isSystem = false) {
        const chatMessage = {
            id: Date.now(),
            sender,
            message,
            isSystem,
            timestamp: new Date().toLocaleTimeString()
        };
        this.chatMessages.push(chatMessage);
        return chatMessage;
    }

    canStart() {
        return this.players.size >= 2 && !this.gameState.isPlaying;
    }

    startGame() {
        if (!this.canStart()) return false;
        
        this.gameState.isPlaying = true;
        this.gameState.currentRound = 1;
        return true;
    }

    submitPlayerAnswers(playerId, answers) {
        this.gameState.roundAnswers.set(playerId, answers);
    }

    getAllPlayersSubmitted() {
        return this.gameState.roundAnswers.size === this.players.size;
    }

    prepareReviewData() {
        const categories = ['nombre', 'apellido', 'ciudad', 'fruto', 'animal', 'color', 'cosa'];
        const reviewItems = [];

        categories.forEach(category => {
            const categoryAnswers = {};
            
            for (const [playerId, answers] of this.gameState.roundAnswers) {
                const answer = answers[category]?.trim().toLowerCase();
                if (answer) {
                    if (!categoryAnswers[answer]) {
                        categoryAnswers[answer] = [];
                    }
                    categoryAnswers[answer].push(this.players.get(playerId));
                }
            }

            Object.entries(categoryAnswers).forEach(([answer, players]) => {
                reviewItems.push({
                    id: `${category}_${answer}_${Date.now()}`,
                    category,
                    answer,
                    players,
                    votes: { valid: 0, invalid: 0 },
                    totalVoters: this.players.size,
                    isValid: null,
                    votedPlayers: new Set()
                });
            });
        });

        this.gameState.reviewData = reviewItems;
        this.gameState.currentReview = 0;
        this.gameState.reviewPhase = true;
        
        return reviewItems;
    }

    submitVote(playerId, reviewId, isValid) {
        const reviewItem = this.gameState.reviewData.find(item => item.id === reviewId);
        if (!reviewItem || reviewItem.votedPlayers.has(playerId)) {
            return false;
        }

        reviewItem.votedPlayers.add(playerId);
        if (isValid) {
            reviewItem.votes.valid++;
        } else {
            reviewItem.votes.invalid++;
        }

        // Determinar si es válida cuando todos han votado
        if (reviewItem.votedPlayers.size === this.players.size) {
            const totalVotes = reviewItem.votes.valid + reviewItem.votes.invalid;
            reviewItem.isValid = reviewItem.votes.valid / totalVotes > 0.5;
        }

        return reviewItem;
    }

    calculateRoundScores() {
        const roundScores = new Map();
        const categories = ['nombre', 'apellido', 'ciudad', 'fruto', 'animal', 'color', 'cosa'];

        // Inicializar puntuaciones de la ronda
        for (const playerId of this.players.keys()) {
            roundScores.set(playerId, 0);
        }

        categories.forEach(category => {
            const categoryAnswers = {};
            
            // Agrupar respuestas por contenido
            for (const [playerId, answers] of this.gameState.roundAnswers) {
                const answer = answers[category]?.trim().toLowerCase();
                if (answer) {
                    if (!categoryAnswers[answer]) {
                        categoryAnswers[answer] = [];
                    }
                    categoryAnswers[answer].push(playerId);
                }
            }

            // Calcular puntos basado en la revisión
            Object.entries(categoryAnswers).forEach(([answer, playerIds]) => {
                const reviewItem = this.gameState.reviewData.find(item => 
                    item.category === category && item.answer === answer
                );

                if (reviewItem && reviewItem.isValid === true) {
                    const points = playerIds.length > 1 ? 50 : 100;
                    playerIds.forEach(playerId => {
                        const currentScore = roundScores.get(playerId) || 0;
                        roundScores.set(playerId, currentScore + points);
                    });
                }
            });
        });

        // Actualizar puntuaciones totales
        for (const [playerId, roundScore] of roundScores) {
            const totalScore = this.gameState.playerScores.get(playerId) + roundScore;
            this.gameState.playerScores.set(playerId, totalScore);
            
            const player = this.players.get(playerId);
            if (player) {
                player.roundScore = roundScore;
                player.totalScore = totalScore;
            }
        }

        return roundScores;
    }

    nextRound() {
        this.gameState.currentRound++;
        this.gameState.roundAnswers.clear();
        this.gameState.reviewPhase = false;
        this.gameState.reviewData = [];
        this.gameState.currentReview = 0;
    }

    isGameFinished() {
        return this.gameState.currentRound > this.settings.rounds;
    }

    getFinalRanking() {
        return Array.from(this.players.values())
            .sort((a, b) => (b.totalScore || 0) - (a.totalScore || 0))
            .map((player, index) => ({
                ...player,
                position: index + 1
            }));
    }
}

// Eventos de Socket.IO
io.on('connection', (socket) => {
    console.log(`Nuevo cliente conectado: ${socket.id}`);

    // Crear nueva sala
    socket.on('create-room', (data) => {
        try {
            const { hostName, settings } = data;
            const room = new GameRoom(socket, { ...settings, hostName });
            gameRooms.set(room.code, room);
            
            socket.join(room.code);
            
            const hostPlayer = room.getPlayersArray().find(p => p.isHost);
            
            socket.emit('room-created', {
                success: true,
                roomCode: room.code,
                player: hostPlayer,
                settings: room.settings
            });

            // Enviar lista de jugadores actualizada
            io.to(room.code).emit('players-updated', room.getPlayersArray());
            
            console.log(`Sala creada: ${room.code} por ${hostName}`);
        } catch (error) {
            socket.emit('room-created', { success: false, error: error.message });
        }
    });

    // Unirse a sala
    socket.on('join-room', (data) => {
        try {
            const { playerName, roomCode } = data;
            const room = gameRooms.get(roomCode);
            
            if (!room) {
                socket.emit('room-joined', { success: false, error: 'Sala no encontrada' });
                return;
            }

            if (room.players.size >= room.settings.maxPlayers) {
                socket.emit('room-joined', { success: false, error: 'Sala llena' });
                return;
            }

            if (room.gameState.isPlaying) {
                socket.emit('room-joined', { success: false, error: 'Juego en progreso' });
                return;
            }

            const player = room.addPlayer(socket, playerName);
            socket.join(roomCode);
            
            socket.emit('room-joined', {
                success: true,
                roomCode,
                player,
                settings: room.settings,
                players: room.getPlayersArray(),
                chatMessages: room.chatMessages
            });

            // Notificar a todos los jugadores
            const joinMessage = room.addChatMessage('Sistema', `${playerName} se ha unido a la sala`, true);
            io.to(roomCode).emit('players-updated', room.getPlayersArray());
            io.to(roomCode).emit('chat-message', joinMessage);
            
            console.log(`${playerName} se unió a la sala ${roomCode}`);
        } catch (error) {
            socket.emit('room-joined', { success: false, error: error.message });
        }
    });

    // Mensaje de chat
    socket.on('chat-message', (data) => {
        const playerInfo = playerSockets.get(socket.id);
        if (!playerInfo) return;
        
        const room = gameRooms.get(playerInfo.roomCode);
        if (!room) return;
        
        const player = room.players.get(playerInfo.playerId);
        if (!player) return;
        
        const message = room.addChatMessage(player.name, data.message);
        io.to(playerInfo.roomCode).emit('chat-message', message);
    });

    // Expulsar jugador
    socket.on('kick-player', (data) => {
        const playerInfo = playerSockets.get(socket.id);
        if (!playerInfo) return;
        
        const room = gameRooms.get(playerInfo.roomCode);
        if (!room) return;
        
        const player = room.players.get(playerInfo.playerId);
        if (!player || !player.isHost) return;
        
        const targetPlayer = Array.from(room.players.values()).find(p => p.id === data.playerId);
        if (!targetPlayer) return;
        
        const targetSocket = io.sockets.sockets.get(targetPlayer.socketId);
        if (targetSocket) {
            targetSocket.emit('kicked-from-room');
            targetSocket.leave(playerInfo.roomCode);
        }
        
        room.removePlayer(targetPlayer.socketId);
        const kickMessage = room.addChatMessage('Sistema', `${targetPlayer.name} ha sido expulsado`, true);
        
        io.to(playerInfo.roomCode).emit('players-updated', room.getPlayersArray());
        io.to(playerInfo.roomCode).emit('chat-message', kickMessage);
    });

    // Iniciar juego
    socket.on('start-game', () => {
        const playerInfo = playerSockets.get(socket.id);
        if (!playerInfo) return;
        
        const room = gameRooms.get(playerInfo.roomCode);
        if (!room) return;
        
        const player = room.players.get(playerInfo.playerId);
        if (!player || !player.isHost) return;
        
        if (!room.canStart()) {
            socket.emit('game-error', { error: 'No se puede iniciar el juego' });
            return;
        }
        
        room.startGame();
        io.to(playerInfo.roomCode).emit('game-started', {
            currentRound: room.gameState.currentRound,
            totalRounds: room.settings.rounds
        });
    });

    // Iniciar ronda
    socket.on('start-round', () => {
        const playerInfo = playerSockets.get(socket.id);
        if (!playerInfo) return;
        
        const room = gameRooms.get(playerInfo.roomCode);
        if (!room) return;
        
        const player = room.players.get(playerInfo.playerId);
        if (!player || !player.isHost) return;
        
        // Generar letra aleatoria
        const availableLetters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').filter(letter => 
            !['Ñ', 'Q', 'X', 'Z'].includes(letter)
        );
        room.gameState.currentLetter = availableLetters[Math.floor(Math.random() * availableLetters.length)];
        
        io.to(playerInfo.roomCode).emit('round-started', {
            round: room.gameState.currentRound,
            letter: room.gameState.currentLetter,
            timeLimit: room.settings.timeLimit
        });
    });

    // Enviar respuestas
    socket.on('submit-answers', (data) => {
        const playerInfo = playerSockets.get(socket.id);
        if (!playerInfo) return;
        
        const room = gameRooms.get(playerInfo.roomCode);
        if (!room) return;
        
        room.submitPlayerAnswers(playerInfo.playerId, data.answers);
        
        // Notificar que el jugador envió sus respuestas
        io.to(playerInfo.roomCode).emit('player-submitted', {
            playerId: playerInfo.playerId,
            submitted: room.gameState.roundAnswers.size,
            total: room.players.size
        });
        
        // Si todos enviaron, iniciar fase de revisión
        if (room.getAllPlayersSubmitted()) {
            const reviewData = room.prepareReviewData();
            io.to(playerInfo.roomCode).emit('review-phase-started', {
                reviewData: reviewData
            });
        }
    });

    // Guardar respuestas aunque el jugador no presione enviar
        socket.on('force-answers', (data) => {
            const playerInfo = playerSockets.get(socket.id);
            if (!playerInfo) return;
            const room = gameRooms.get(playerInfo.roomCode);
            if (!room) return;

            // Registrar lo que haya escrito
            room.submitPlayerAnswers(playerInfo.playerId, data.answers);
        });

        // Cuando alguien toca STOP
        socket.on('stop-round', () => {
            const playerInfo = playerSockets.get(socket.id);
            if (!playerInfo) return;
            const room = gameRooms.get(playerInfo.roomCode);
            if (!room) return;

            // Avisar a todos que alguien detuvo la ronda
            io.to(playerInfo.roomCode).emit('chat-message', {
                sender: "Sistema",
                message: `${room.players.get(playerInfo.playerId).name} ha detenido la ronda con STOP`,
                isSystem: true
            });

            // Recolectar automáticamente lo que haya digitado cada jugador
            room.players.forEach(player => {
                const socketPlayer = io.sockets.sockets.get(player.socketId);
                if (socketPlayer) {
                    socketPlayer.emit("collect-answers");
                }
            });

            // Preparar revisión con lo que haya
            const reviewData = room.prepareReviewData();
            io.to(playerInfo.roomCode).emit('review-phase-started', {
                reviewData: reviewData
            });
        });



    // Votar en revisión
    socket.on('submit-vote', (data) => {
        const playerInfo = playerSockets.get(socket.id);
        if (!playerInfo) return;
        
        const room = gameRooms.get(playerInfo.roomCode);
        if (!room) return;
        
        const reviewItem = room.submitVote(playerInfo.playerId, data.reviewId, data.isValid);
        if (!reviewItem) return;
        
        io.to(playerInfo.roomCode).emit('vote-submitted', {
            reviewId: data.reviewId,
            votes: reviewItem.votes,
            isValid: reviewItem.isValid,
            votedCount: reviewItem.votedPlayers.size,
            totalVoters: reviewItem.totalVoters
        });
        
        // Si todos votaron en todos los items, calcular puntuaciones
        const allVotesComplete = room.gameState.reviewData.every(item => 
            item.votedPlayers.size === room.players.size
        );

        if (allVotesComplete) {
            const roundScores = room.calculateRoundScores();
            const isFinished = room.gameState.currentRound >= room.settings.rounds;

            io.to(playerInfo.roomCode).emit('round-results', {
                roundScores: Object.fromEntries(roundScores),
                players: room.getPlayersArray(),
                currentRound: room.gameState.currentRound,
                totalRounds: room.settings.rounds,
                isGameFinished: isFinished
            });

            // Si el juego terminó, emitir los resultados finales a todos inmediatamente
            if (isFinished) {
                const finalRanking = room.getFinalRanking();
                io.to(playerInfo.roomCode).emit('game-finished', { finalRanking });
            }
        }

    });

    // Siguiente ronda
    socket.on('next-round', () => {
        const playerInfo = playerSockets.get(socket.id);
        if (!playerInfo) return;
        
        const room = gameRooms.get(playerInfo.roomCode);
        if (!room) return;
        
        const player = room.players.get(playerInfo.playerId);
        if (!player || !player.isHost) return;
        
        if (room.isGameFinished()) {
            const finalRanking = room.getFinalRanking();
            io.to(playerInfo.roomCode).emit('game-finished', {
                finalRanking
            });
        } else {
            room.nextRound();

        // Generar la nueva letra
        const availableLetters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').filter(letter => 
            !['Ñ', 'Q', 'X', 'Z'].includes(letter)
        );
        room.gameState.currentLetter = availableLetters[Math.floor(Math.random() * availableLetters.length)];

        // Enviar a todos los jugadores que inicia la nueva ronda
        io.to(playerInfo.roomCode).emit('round-started', {
            round: room.gameState.currentRound,
            letter: room.gameState.currentLetter,
            timeLimit: room.settings.timeLimit
        });

        }
    });

    // Desconexión
    socket.on('disconnect', () => {
        const playerInfo = playerSockets.get(socket.id);
        if (!playerInfo) return;
        
        const room = gameRooms.get(playerInfo.roomCode);
        if (!room) return;
        
        const result = room.removePlayer(socket.id);
        if (!result) return;
        
        const { removedPlayer, newHost } = result;
        
        if (room.players.size === 0) {
            // Eliminar sala vacía
            gameRooms.delete(playerInfo.roomCode);
            console.log(`Sala ${playerInfo.roomCode} eliminada - sin jugadores`);
        } else {
            let message = `${removedPlayer.name} se ha desconectado`;
            if (newHost) {
                message += `. ${newHost.name} es ahora el anfitrión`;
            }
            
            const disconnectMessage = room.addChatMessage('Sistema', message, true);
            io.to(playerInfo.roomCode).emit('players-updated', room.getPlayersArray());
            io.to(playerInfo.roomCode).emit('chat-message', disconnectMessage);
        }
        
        console.log(`Cliente desconectado: ${socket.id}`);
    });

        // Si algún cliente (por ejemplo host) pide explícitamente el ranking final
    socket.on('request-final-ranking', () => {
        const playerInfo = playerSockets.get(socket.id);
        if (!playerInfo) return;
        const room = gameRooms.get(playerInfo.roomCode);
        if (!room) return;
        const finalRanking = room.getFinalRanking();
        socket.emit('game-finished', { finalRanking });
    });

    // Permitir que el host envie una acción al terminar el juego para redirigir a todos
    socket.on('end-game-action', (data) => {
        const playerInfo = playerSockets.get(socket.id);
        if (!playerInfo) return;
        const room = gameRooms.get(playerInfo.roomCode);
        if (!room) return;
        const player = room.players.get(playerInfo.playerId);
        if (!player || !player.isHost) return;

        // Broadcast a todos los jugadores de la sala con la acción solicitada
        io.to(playerInfo.roomCode).emit('redirect-after-game', { action: data.action });

        // (Opcional) si quieres reiniciar el estado del room cuando el host elige 'new',
        // puedes restablecer room.gameState aquí. Lo dejé comentado por si quieres limpiar.
        if (data.action === 'new') {
            room.gameState = {
                currentRound: 1,
                currentLetter: '',
                isPlaying: false,
                roundAnswers: new Map(),
                playerScores: new Map(),
                reviewPhase: false,
                reviewData: [],
                currentReview: 0
            };
            // reiniciar puntuaciones
            room.players.forEach(p => {
                p.roundScore = 0;
                p.totalScore = 0;
            });
        }
        
    });




});

// Iniciar servidor
server.listen(PORT, '0.0.0.0', () => {
    const localIP = getLocalIP();
    console.log('='.repeat(50));
    console.log('🎮 SERVIDOR STOP GAME INICIADO');
    console.log('='.repeat(50));
    console.log(`🌐 Servidor corriendo en puerto: ${PORT}`);
    console.log(`🏠 Acceso local: http://localhost:${PORT}`);
    console.log(`📡 Acceso desde red: http://${localIP}:${PORT}`);
    console.log('='.repeat(50));
    console.log('📋 Para jugar en red local:');
    console.log(`   1. Comparte esta IP: ${localIP}:${PORT}`);
    console.log(`   2. Los jugadores deben abrir: http://${localIP}:${PORT}`);
    console.log('='.repeat(50));
});

// Manejo de errores
process.on('uncaughtException', (error) => {
    console.error('Error no capturado:', error);
});

process.on('unhandledRejection', (reason, promise) => {
    console.error('Promesa rechazada no manejada:', reason);
});