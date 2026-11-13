import 'dotenv/config';
import { Sequelize } from 'sequelize';

const sequelize = new Sequelize(
    process.env.MSSQL_DB,
    process.env.MSSQL_USER,
    process.env.MSSQL_PASSWORD,
    {
        host: process.env.MSSQL_HOST,
        port: Number(process.env.MSSQL_PORT) || 1433,
        dialect: process.env.MSSQL_DIALECT || 'mssql',
        logging: false,
        dialectOptions: {
            options: {
                encrypt: false,
                trustServerCertificate: true,
            },
        },
    }
);

export default sequelize;
