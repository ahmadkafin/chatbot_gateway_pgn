import chatServices from "../services/chatServices.js";
import { receiveMessage } from "./emit/reieve_message.emit.js";
import aiEngine from "../api/aiClient.js";

let lastWarmupTime = 0;
// 5m warmup
const WARMUP_INTERVAL_MS = 5 * 60 * 1000;

export default (io) => {
    io.on("connection", (socket) => {
        console.log("⚡ User connected:", socket.id);

        const now = Date.now();
        if (now - lastWarmupTime > WARMUP_INTERVAL_MS) {
            lastWarmupTime = now;
            console.log("Triggering AI Model warmup...")
            aiEngine.warmup().catch(err => console.error("Warmup failed:", err));
        }

        socket.on("send_message", async (data) => {
            try {
                const { message } = data;
                // console.log(`question is ${data}`)
                console.log("Data yang diterima backend:", data);
                await chatServices.chatProcess(socket.id, message);

            } catch (error) {
                console.error("Socket Error:", error.message);
                socket.emit("receive_message", {
                    answer: "Maaf, saya gagal mengakses data saat ini.",
                    error: true
                });
            }
        });

        socket.on("user_ask", async (data) => {
            try {
                const { question, username, sessionid, groupname } = data;
                console.log("Data (stream) yang diterima backend:", data);
                const finalName = socket.session?.usersNames || username || 'User';
                const sessionId = socket.session?.session_id || sessionid || '00000000';
                const role = socket.session?.groupNames || groupname || 'users';
                await chatServices.chatProcessStream(socket.id, question, finalName, sessionId, role);
            } catch (error) {
                console.error("Socket Error:", error);
                socket.emit("ai_stream", {
                    type: 'error',
                    message: "Maaf, saya gagal mengakses data saat ini."
                });
            }
        });

        socket.on("disconnect", () => {
            console.log("❌ User disconnected:", socket.id);
        });
    })
}