import 'dotenv/config';
import { DataTypes } from 'sequelize';
import sequelize from '../config/database.js';

const UsersLog = sequelize.define(
    'users_log',
    {
        usersIdsss: {
            type: DataTypes.STRING,
            autoIncrement: false,
            primaryKey: true
        },
        logontime: {
            type: DataTypes.STRING,
            allowNull: false
        },
        keterangan: {
            type: DataTypes.STRING(250),
            allowNull: false,
        }
    },
    {
        tableName: 'USERS_LOG',
        schema: process.env.MSSQL_SCHEMA || 'pgn',
        timestamps: false,
    }
);

export default UsersLog;
