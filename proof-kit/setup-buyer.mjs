import { setupBuyer } from './buyer.mjs';

process.exitCode = await setupBuyer({ address: process.env.BUYER_ADDRESS });
