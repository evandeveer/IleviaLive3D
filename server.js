// Lancement local : npm start
import http from 'node:http';
import { handle, warmUp } from './handler.js';

const PORT = Number(process.env.PORT) || 3000;

await warmUp();
http.createServer(handle).listen(PORT, () => console.log(`➜ http://localhost:${PORT}`));
