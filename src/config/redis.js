import { configDotenv } from "dotenv";
import { createClient } from "redis";

configDotenv();

const redisHost = process.env.REDIS_SRV || "127.0.0.1";
const redisPassword = encodeURIComponent(process.env.REDIS_PWD || "");
const redisUrl = process.env.REDIS_USR
    ? `redis://${process.env.REDIS_USR}:${redisPassword}@${redisHost}:6379`
    : `redis://:${redisPassword}@${redisHost}:6379`;

const redisClient = createClient({ url: redisUrl });

redisClient.on('error', (err) => console.error('Redis error', err));

const shouldAutoConnect = process.env.NODE_ENV !== 'test' && Boolean(process.env.REDIS_SRV);

if (shouldAutoConnect) {
    (async () => {
        try {
            await redisClient.connect();
            console.log('redisClient connected successfully');
        } catch (e) {
            console.error('Redis connect failed', e);
        }
    })();
}

export default redisClient;
