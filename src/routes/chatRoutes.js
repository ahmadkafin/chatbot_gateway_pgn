import chatController from "../controllers/chatController.js";
import logController from "../controllers/logController.js";
import { authHttp } from "../middlewares/auth.js";

export default (app) => {
    app.post('/logs/', authHttp, logController.createLog);
    app.get('/api/chat/export/:exportId', authHttp, chatController.exports);
    app.get('/api/conversations', authHttp, chatController.listConversations);
    app.get('/api/conversations/:conversationId/sync', authHttp, chatController.syncConversation);
    app.get('/api/conversations/:conversationId/messages', authHttp, chatController.getConversationMessages);
    app.patch('/api/conversations/:conversationId', authHttp, chatController.renameConversation);
    app.delete('/api/conversations/:conversationId', authHttp, chatController.deleteConversation);
};
