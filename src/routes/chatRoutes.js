import chatController from "../controllers/chatController.js";
import logController from "../controllers/logController.js";
import { authHttp } from "../middlewares/auth.js";

export default (app) => {
    app.post('/logs/', authHttp, logController.createLog);
    app.get('/api/chat/export/:exportId', authHttp, chatController.exports);
};


