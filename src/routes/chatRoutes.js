import chatController from "../controllers/chatController.js";
import { authHttp } from "../middlewares/auth.js";

export default (app) => {
    app.post('/logs/', authHttp, chatController.chatHandleClient);
    app.get('/api/chat/export/:exportId', authHttp, chatController.exports);
};


