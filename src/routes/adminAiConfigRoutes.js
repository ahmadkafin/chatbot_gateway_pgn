import adminAiConfigController from '../controllers/adminAiConfigController.js';
import { authHttp, requireAdmin } from '../middlewares/auth.js';

export default (app) => {
    const adminGuard = [authHttp, requireAdmin];

    // Schema Tables & Columns
    app.get('/api/admin/ai-schemas', ...adminGuard, adminAiConfigController.listSchemas);
    app.get('/api/admin/ai-schemas/:id', ...adminGuard, adminAiConfigController.getSchema);
    app.post('/api/admin/ai-schemas', ...adminGuard, adminAiConfigController.createSchema);
    app.patch('/api/admin/ai-schemas/:id', ...adminGuard, adminAiConfigController.updateSchema);
    app.delete('/api/admin/ai-schemas/:id', ...adminGuard, adminAiConfigController.deleteSchema);

    app.post('/api/admin/ai-schemas/:id/columns', ...adminGuard, adminAiConfigController.addColumn);
    app.patch(
        '/api/admin/ai-schemas/:id/columns/:columnId',
        ...adminGuard,
        adminAiConfigController.updateColumn
    );
    app.delete(
        '/api/admin/ai-schemas/:id/columns/:columnId',
        ...adminGuard,
        adminAiConfigController.deleteColumn
    );

    // Role Table Permissions
    app.get('/api/admin/ai-rbac/roles', ...adminGuard, adminAiConfigController.listRoles);
    app.get('/api/admin/ai-rbac/roles/:roleName', ...adminGuard, adminAiConfigController.getRole);
    app.put('/api/admin/ai-rbac/roles/:roleName', ...adminGuard, adminAiConfigController.replaceRole);
    app.delete(
        '/api/admin/ai-rbac/roles/:roleName',
        ...adminGuard,
        adminAiConfigController.deleteRole
    );
};
