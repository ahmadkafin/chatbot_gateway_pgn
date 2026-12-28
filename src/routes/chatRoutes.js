import chatController from "../controllers/chatController.js";
import logController from "../controllers/logController.js";
import { authHttp, requireNonGuest } from "../middlewares/auth.js";
import { createTicketUploadMiddleware } from "../services/ticketUploadService.js";

export default (app, deps = {}) => {
    const authMiddleware = deps.authHttp || authHttp;
    const nonGuestMiddleware = deps.requireNonGuest || requireNonGuest;
    const uploadMiddleware = deps.uploadMiddleware || createTicketUploadMiddleware();
    const controller = deps.chatController || chatController;
    const logs = deps.logController || logController;

    app.post('/logs/', authMiddleware, logs.createLog);
    app.post(
        '/api/chat/upload',
        authMiddleware,
        nonGuestMiddleware,
        uploadMiddleware,
        controller.uploadAttachments
    );
    app.get('/api/chat/export/:exportId', authMiddleware, controller.exports);
    app.get('/api/conversations', authMiddleware, controller.listConversations);
    app.get('/api/conversations/:conversationId/sync', authMiddleware, controller.syncConversation);
    app.get('/api/conversations/:conversationId/messages', authMiddleware, controller.getConversationMessages);
    app.patch('/api/conversations/:conversationId', authMiddleware, controller.renameConversation);
    app.delete('/api/conversations/:conversationId', authMiddleware, controller.deleteConversation);
};
