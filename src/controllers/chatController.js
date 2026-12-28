import 'dotenv/config';
import axios from 'axios';
import defaultChatServices from '../services/chatServices.js';
import { getHttpIdentity } from '../utils/identity.js';
import { getHttpForwardCookie } from '../middlewares/auth.js';
import { resolveHttpClientContext } from '../utils/clientContext.js';
import { normalizeGatewayError } from '../utils/gatewayError.js';
import { logInfo, logWarn } from '../utils/logger.js';

export class ChatController {
    constructor({ chatServices } = {}) {
        this.chatServices = chatServices || defaultChatServices;
    }

    chatHandleClient = async (req, res) => {
        try {
            const { question, conversation_id, client_message_id, attachments } = req.body || {};
            const identity = getHttpIdentity(req);
            const cookieHeader = getHttpForwardCookie(req);
            const { clientType, location } = resolveHttpClientContext(req);

            const accepted = await this.chatServices.submitAskMessage({
                conversationId: conversation_id || null,
                userId: identity.userId,
                username: identity.username,
                role: identity.role,
                question,
                attachments,
                cookieHeader,
                clientMessageId: client_message_id || null,
                clientType,
                location,
            });

            return res.status(202).json({
                status: 202,
                success: true,
                data: accepted,
                timestamps: new Date(),
            });
        } catch (e) {
            const gwErr = normalizeGatewayError(e);
            return res.status(gwErr.statusCode).json({
                status: gwErr.statusCode,
                success: false,
                code: gwErr.code,
                message: gwErr.message,
                ...(gwErr.details ? { details: gwErr.details } : {}),
                timestamps: new Date(),
            });
        }
    };

    _sendGatewayError(res, err, logMessage = null, logContext = null) {
        const gwErr = normalizeGatewayError(err);
        if (logMessage) {
            logWarn('ChatController', logMessage, {
                ...(logContext || {}),
                code: gwErr.code,
                status: gwErr.statusCode,
            });
        }
        return res.status(gwErr.statusCode).json({
            success: false,
            code: gwErr.code,
            message: gwErr.message,
            ...(gwErr.details ? { details: gwErr.details } : {}),
        });
    }

    listConversations = async (req, res) => {
        const identity = getHttpIdentity(req);
        const limit = req.query?.limit !== undefined ? Number(req.query.limit) : undefined;
        const cursor = req.query?.cursor || null;

        try {
            const data = await this.chatServices.listConversations({
                userId: identity.userId,
                limit,
                cursor,
            });

            return res.status(200).json({
                success: true,
                data,
            });
        } catch (e) {
            return this._sendGatewayError(res, e, 'HTTP list percakapan gagal', {
                user_id: identity.userId,
            });
        }
    };

    getConversationMessages = async (req, res) => {
        const { conversationId } = req.params;
        const beforeMessageId = req.query?.before_message_id || null;
        const limit = req.query?.limit !== undefined ? Number(req.query.limit) : undefined;
        const identity = getHttpIdentity(req);

        try {
            const data = await this.chatServices.getConversationMessages({
                conversationId,
                userId: identity.userId,
                beforeMessageId,
                limit,
            });

            return res.status(200).json({
                success: true,
                data,
            });
        } catch (e) {
            return this._sendGatewayError(res, e, 'HTTP get messages percakapan gagal', {
                conversation_id: conversationId,
                user_id: identity.userId,
            });
        }
    };

    renameConversation = async (req, res) => {
        const { conversationId } = req.params;
        const { title } = req.body || {};
        const identity = getHttpIdentity(req);

        try {
            const data = await this.chatServices.renameConversation({
                conversationId,
                userId: identity.userId,
                title,
            });

            logInfo('ChatController', 'HTTP rename percakapan berhasil', {
                conversation_id: conversationId,
                user_id: identity.userId,
            });

            return res.status(200).json({
                success: true,
                data,
            });
        } catch (e) {
            return this._sendGatewayError(res, e, 'HTTP rename percakapan gagal', {
                conversation_id: conversationId,
                user_id: identity.userId,
            });
        }
    };

    deleteConversation = async (req, res) => {
        const { conversationId } = req.params;
        const identity = getHttpIdentity(req);

        try {
            const data = await this.chatServices.deleteConversation({
                conversationId,
                userId: identity.userId,
            });

            logInfo('ChatController', 'HTTP delete percakapan berhasil', {
                conversation_id: conversationId,
                user_id: identity.userId,
            });

            return res.status(200).json({
                success: true,
                data,
            });
        } catch (e) {
            return this._sendGatewayError(res, e, 'HTTP delete percakapan gagal', {
                conversation_id: conversationId,
                user_id: identity.userId,
            });
        }
    };

    syncConversation = async (req, res) => {
        const { conversationId } = req.params;
        const afterMessageId = req.query?.after_message_id || null;
        const limit = req.query?.limit !== undefined ? Number(req.query.limit) : undefined;
        const identity = getHttpIdentity(req);

        try {
            const snapshot = await this.chatServices.getSyncSnapshot({
                conversationId,
                userId: identity.userId,
                afterMessageId,
                limit,
            });

            logInfo('ChatController', 'HTTP sync percakapan berhasil', {
                conversation_id: conversationId,
                user_id: identity.userId,
                status: snapshot.status,
            });

            return res.status(200).json({
                success: true,
                data: snapshot,
            });
        } catch (e) {
            const gwErr = normalizeGatewayError(e);
            logWarn('ChatController', 'HTTP sync percakapan gagal', {
                conversation_id: conversationId,
                user_id: identity.userId,
                code: gwErr.code,
                status: gwErr.statusCode,
            });

            return res.status(gwErr.statusCode).json({
                success: false,
                code: gwErr.code,
                message: gwErr.message,
                ...(gwErr.details ? { details: gwErr.details } : {}),
            });
        }
    };

    uploadAttachments = async (req, res) => {
        const attachments = Array.isArray(req.uploadedAttachments) ? req.uploadedAttachments : [];
        return res.status(200).json({
            success: true,
            attachments,
        });
    };

    exports = async (req, res) => {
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
                    message:
                        'Tautan unduh kedaluwarsa atau tidak valid. Silakan ajukan pertanyaan ulang di chat.',
                });
            }
            console.error('Error saat proxy download:', error.message);
            res.status(500).json({
                success: false,
                message: 'Gagal mengunduh file dari server analitik.',
            });
        }
    };
}

const chatController = new ChatController();
export default chatController;
