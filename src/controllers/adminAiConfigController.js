import defaultAiConfigService from '../services/aiConfigService.js';
import { getHttpIdentity } from '../utils/identity.js';
import { normalizeGatewayError } from '../utils/gatewayError.js';
import { logWarn } from '../utils/logger.js';

export class AdminAiConfigController {
    constructor({ aiConfigService } = {}) {
        this.service = aiConfigService || defaultAiConfigService;
    }

    _getActorUserId(req) {
        const identity = getHttpIdentity(req);
        return identity.userId || null;
    }

    _sendGatewayError(res, err, logMessage = null, logContext = null) {
        const gwErr = normalizeGatewayError(err);
        if (logMessage) {
            logWarn('AdminAiConfigController', logMessage, {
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

    listSchemas = async (req, res) => {
        try {
            const data = await this.service.listSchemas({
                isActive: req.query?.is_active,
                search: req.query?.search,
            });
            return res.status(200).json({ success: true, data });
        } catch (err) {
            return this._sendGatewayError(res, err, 'List AI schemas gagal');
        }
    };

    getSchema = async (req, res) => {
        const { id } = req.params;
        try {
            const data = await this.service.getSchema(id);
            return res.status(200).json({ success: true, data });
        } catch (err) {
            return this._sendGatewayError(res, err, 'Get AI schema gagal', { id });
        }
    };

    createSchema = async (req, res) => {
        const actorUserId = this._getActorUserId(req);
        try {
            const data = await this.service.createSchema(req.body, actorUserId);
            return res.status(201).json({ success: true, data });
        } catch (err) {
            return this._sendGatewayError(res, err, 'Create AI schema gagal', {
                actor_user_id: actorUserId,
            });
        }
    };

    updateSchema = async (req, res) => {
        const { id } = req.params;
        const actorUserId = this._getActorUserId(req);
        try {
            const data = await this.service.updateSchema(id, req.body, actorUserId);
            return res.status(200).json({ success: true, data });
        } catch (err) {
            return this._sendGatewayError(res, err, 'Update AI schema gagal', {
                id,
                actor_user_id: actorUserId,
            });
        }
    };

    deleteSchema = async (req, res) => {
        const { id } = req.params;
        const actorUserId = this._getActorUserId(req);
        try {
            const data = await this.service.deleteSchema(id, actorUserId);
            return res.status(200).json({ success: true, data });
        } catch (err) {
            return this._sendGatewayError(res, err, 'Delete AI schema gagal', {
                id,
                actor_user_id: actorUserId,
            });
        }
    };

    addColumn = async (req, res) => {
        const { id } = req.params;
        try {
            const data = await this.service.addColumn(id, req.body);
            return res.status(201).json({ success: true, data });
        } catch (err) {
            return this._sendGatewayError(res, err, 'Add AI schema column gagal', { id });
        }
    };

    updateColumn = async (req, res) => {
        const { id, columnId } = req.params;
        try {
            const data = await this.service.updateColumn(id, columnId, req.body);
            return res.status(200).json({ success: true, data });
        } catch (err) {
            return this._sendGatewayError(res, err, 'Update AI schema column gagal', {
                id,
                column_id: columnId,
            });
        }
    };

    deleteColumn = async (req, res) => {
        const { id, columnId } = req.params;
        try {
            const data = await this.service.deleteColumn(id, columnId);
            return res.status(200).json({ success: true, data });
        } catch (err) {
            return this._sendGatewayError(res, err, 'Delete AI schema column gagal', {
                id,
                column_id: columnId,
            });
        }
    };

    listRoles = async (_req, res) => {
        try {
            const data = await this.service.listRoles();
            return res.status(200).json({ success: true, data });
        } catch (err) {
            return this._sendGatewayError(res, err, 'List AI RBAC roles gagal');
        }
    };

    getRole = async (req, res) => {
        const { roleName } = req.params;
        try {
            const data = await this.service.getRole(roleName);
            return res.status(200).json({ success: true, data });
        } catch (err) {
            return this._sendGatewayError(res, err, 'Get AI RBAC role gagal', {
                role_name: roleName,
            });
        }
    };

    replaceRole = async (req, res) => {
        const { roleName } = req.params;
        const actorUserId = this._getActorUserId(req);
        try {
            const data = await this.service.replaceRole(roleName, req.body, actorUserId);
            return res.status(200).json({ success: true, data });
        } catch (err) {
            return this._sendGatewayError(res, err, 'Replace AI RBAC role gagal', {
                role_name: roleName,
                actor_user_id: actorUserId,
            });
        }
    };

    deleteRole = async (req, res) => {
        const { roleName } = req.params;
        try {
            const data = await this.service.deleteRole(roleName, {
                force: req.query?.force,
            });
            return res.status(200).json({ success: true, data });
        } catch (err) {
            return this._sendGatewayError(res, err, 'Delete AI RBAC role gagal', {
                role_name: roleName,
            });
        }
    };
}

const adminAiConfigController = new AdminAiConfigController();
export default adminAiConfigController;
