import 'dotenv/config';
import axios from "axios";
import chatServices from "../services/chatServices.js";

class ChatController {
    async chatHandleClient(req, res) {
        try {
            const { question } = req.body;
            const response = chatServices.chatProcess(question);
            return res.status(200).json({
                status: 200,
                message: response,
                timestamps: new Date(),
            });
        } catch (e) {
            console.error(`Server Error with message ${e.message}`);
            return res.status(500).json({
                status: 500,
                message: "Server error",
                timestamps: new Date(),
            })
        }
    }

    async exports(req, res) {
        const { exportId } = req.params;
        const format = req.query.format || 'xlsx';
        try {
            const response = await axios({
                method: 'get',
                url: `${process.env.PYTHON_ENGINE_URL}/api/chat/export/${exportId}`,
                params: { format },
                responseType: 'stream',
                timeout: 30000,
            });
            if (response.headers['content-type']) {
                res.setHeader('Content-Type', response.headers['content-type']);
            }
            if (response.headers['content-disposition']) {
                res.setHeader('Content-Disposition', response.headers['content-disposition']);
            }
            res.setHeader('Cache-Control', 'no-store');
            response.data.pipe(res);
        } catch (error) {
            if (error.response && error.response.status === 404) {
                return res.status(404).json({
                    success: false,
                    message: 'Tautan unduh kedaluwarsa atau tidak valid. Silakan ajukan pertanyaan ulang di chat.'
                });
            }
            console.error('Error saat proxy download:', error.message);
            res.status(500).json({
                success: false,
                message: 'Gagal mengunduh file dari server analitik.'
            });
        }
    }
}

const chatController = new ChatController();
export default chatController;