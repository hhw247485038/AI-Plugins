import { parentPort, workerData } from 'node:worker_threads';
import { readCallDetails } from './call-details.mjs';

parentPort.postMessage(readCallDetails(workerData));
