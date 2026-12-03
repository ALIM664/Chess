
const express = require("express");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const { Server } = require("socket.io");
const { Chess } = require("chess.js");

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
    cors: {
        origin: true,
        credentials: true
    }
});

const PORT = process.env.PORT || 3000;

app.get("/", (req, res) => {
    res.sendFile(path.join(__dirname, "chess.html"));
});

app.get("/chess.html", (req, res) => {
    res.sendFile(path.join(__dirname, "chess.html"));
});

/* =====================================================
   ДАННЫЕ
===================================================== */

const requests = new Map();
const socketRequests = new Map();

const profiles = new Map();

const matches = new Map();
const socketMatches = new Map();

const ALLOWED_AVATARS = ["K", "Q", "R", "B", "N", "P"];


/* =====================================================
   ПРОФИЛЬ
===================================================== */

function cleanProfile(data = {}) {

    let nickname = String(data.nickname || "Игрок")
        .replace(/[\u0000-\u001F\u007F]/g, "")
        .trim()
        .slice(0, 20);

    if (!nickname) nickname = "Игрок";

    const color = /^#[0-9a-fA-F]{6}$/.test(data.pieceColor)
        ? data.pieceColor
        : "#ffffff";

    const avatar = ALLOWED_AVATARS.includes(data.avatar)
        ? data.avatar
        : "Q";

    return {
        nickname,
        pieceColor: color,
        avatar
    };

}


/* =====================================================
   СПИСОК ЗАЯВОК
===================================================== */

function publicRequests() {

    return Array.from(requests.values()).map(r => ({
        id: r.id,
        nickname: r.profile.nickname,
        pieceColor: r.profile.pieceColor,
        avatar: r.profile.avatar,
        createdAt: r.createdAt
    }));

}


function broadcastRequests() {

    io.emit("lobby:requests", publicRequests());

}


function removeRequestBySocket(socketId) {

    const id = socketRequests.get(socketId);

    if (!id) return;

    requests.delete(id);
    socketRequests.delete(socketId);

}


function removePlayerRequests(socketId) {

    removeRequestBySocket(socketId);

}


/* =====================================================
   СОЗДАНИЕ ПАРТИИ
===================================================== */

function createMatch(requester, accepter) {

    const matchId = crypto.randomBytes(16).toString("hex");

    const match = {
        id: matchId,
        chess: new Chess(),

        white: requester.socketId,
        black: accepter.socketId,

        profiles: {
            white: requester.profile,
            black: accepter.profile
        }
    };

    matches.set(matchId, match);

    socketMatches.set(requester.socketId, matchId);
    socketMatches.set(accepter.socketId, matchId);

    const fen = match.chess.fen();

    // Автор заявки получает белые фигуры.
    io.to(requester.socketId).emit("game:started", {
        matchId,
        color: 1,
        fen,
        opponent: accepter.profile
    });

    // Принявший заявку получает чёрные фигуры.
    io.to(accepter.socketId).emit("game:started", {
        matchId,
        color: -1,
        fen,
        opponent: requester.profile
    });

}


/* =====================================================
   SOCKET.IO
===================================================== */

io.on("connection", socket => {

    console.log("Подключился:", socket.id);

    socket.on("profile:update", data => {

        profiles.set(socket.id, cleanProfile(data));

    });


    /* Получить заявки */

    socket.on("lobby:get", () => {

        socket.emit("lobby:requests", publicRequests());

    });


    /* =================================================
       ПОДАТЬ ЗАЯВКУ
    ================================================= */

    socket.on("lobby:request", data => {

        if (socketMatches.has(socket.id)) {

            socket.emit("lobby:error", {
                message: "Ты уже находишься в партии."
            });

            return;
        }

        // Нельзя создать несколько заявок от одного соединения.
        if (socketRequests.has(socket.id)) {

            socket.emit("lobby:own-request", {
                id: socketRequests.get(socket.id)
            });

            return;
        }

        const profile = cleanProfile(data);

        profiles.set(socket.id, profile);

        const id = crypto.randomBytes(12).toString("hex");

        const request = {
            id,
            socketId: socket.id,
            profile,
            createdAt: Date.now()
        };

        requests.set(id, request);
        socketRequests.set(socket.id, id);

        socket.emit("lobby:own-request", { id });

        broadcastRequests();

    });


    /* =================================================
       ОТМЕНИТЬ ЗАЯВКУ
    ================================================= */

    socket.on("lobby:cancel", () => {

        if (socketMatches.has(socket.id)) return;

        removeRequestBySocket(socket.id);

        socket.emit("lobby:own-request", null);

        broadcastRequests();

    });


    /* =================================================
       ПРИНЯТЬ ЗАЯВКУ
    ================================================= */

    socket.on("lobby:accept", data => {

        if (socketMatches.has(socket.id)) {

            socket.emit("lobby:error", {
                message: "Ты уже находишься в партии."
            });

            return;
        }

        const request = requests.get(data?.requestId);

        if (!request) {

            socket.emit("lobby:error", {
                message: "Эта заявка уже недоступна."
            });

            return;
        }

        if (request.socketId === socket.id) {

            socket.emit("lobby:error", {
                message: "Нельзя принять собственную заявку."
            });

            return;
        }

        if (socketMatches.has(request.socketId)) {

            requests.delete(request.id);
            socketRequests.delete(request.socketId);

            broadcastRequests();

            return;
        }

        const requesterSocket = io.sockets.sockets.get(
            request.socketId
        );

        if (!requesterSocket) {

            requests.delete(request.id);
            socketRequests.delete(request.socketId);

            broadcastRequests();

            return;
        }

        const accepterProfile = profiles.get(socket.id) ||
            cleanProfile();

        profiles.set(socket.id, accepterProfile);

        const requester = {
            socketId: request.socketId,
            profile: request.profile
        };

        const accepter = {
            socketId: socket.id,
            profile: accepterProfile
        };

        // Удаляем заявки обоих участников.
        removePlayerRequests(request.socketId);
        removePlayerRequests(socket.id);

        broadcastRequests();

        // Запускаем партию.
        createMatch(requester, accepter);

    });


    /* =================================================
       ХОДЫ В ПАРТИИ
    ================================================= */

    socket.on("game:move", data => {

        const matchId = socketMatches.get(socket.id);

        if (!matchId || matchId !== data?.matchId) {
            return;
        }

        const match = matches.get(matchId);

        if (!match) return;

        const isWhite = match.white === socket.id;
        const isBlack = match.black === socket.id;

        if (!isWhite && !isBlack) return;

        const expectedColor = match.chess.turn();

        if (
            (isWhite && expectedColor !== "w") ||
            (isBlack && expectedColor !== "b")
        ) {
            socket.emit("game:move:error", {
                message: "Сейчас ход соперника.",
                fen: match.chess.fen()
            });

            return;
        }

        const uci = String(data.uci || "");

        if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) {
            return;
        }

        const moveData = {
            from: uci.slice(0, 2),
            to: uci.slice(2, 4)
        };

        if (uci.length === 5) {
            moveData.promotion = uci[4];
        }

        let move;

        try {

            move = match.chess.move(moveData);

        } catch (error) {

            move = null;

        }

        if (!move) {

            socket.emit("game:move:error", {
                message: "Сервер отклонил ход.",
                fen: match.chess.fen()
            });

            return;
        }

        const nextFen = match.chess.fen();

        const opponentSocket = isWhite
            ? match.black
            : match.white;

        // Передаём ход противнику.
        io.to(opponentSocket).emit("game:move", {
            matchId,
            uci,
            fen: nextFen,
            san: move.san
        });

        // Подтверждаем ход отправителю.
        socket.emit("game:move:ack", {
            matchId,
            fen: nextFen
        });

        if (match.chess.isGameOver()) {

            const result = match.chess.isCheckmate()
                ? "checkmate"
                : "draw";

            io.to(match.white).emit("game:finished", {
                matchId,
                result
            });

            io.to(match.black).emit("game:finished", {
                matchId,
                result
            });

        }

    });


    /* =================================================
       ОТКЛЮЧЕНИЕ ИГРОКА
    ================================================= */

    socket.on("disconnect", () => {

        console.log("Отключился:", socket.id);

        removeRequestBySocket(socket.id);

        profiles.delete(socket.id);

        const matchId = socketMatches.get(socket.id);

        if (matchId) {

            const match = matches.get(matchId);

            if (match) {

                const opponent = match.white === socket.id
                    ? match.black
                    : match.white;

                io.to(opponent).emit("game:opponent-left");

                socketMatches.delete(opponent);

            }

            matches.delete(matchId);
            socketMatches.delete(socket.id);

        }

        broadcastRequests();

    });

});


server.listen(PORT, () => {

    console.log("Chess server started on port " + PORT);

});
