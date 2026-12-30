/**
 * === AUTH MIDDLEWARE ===
 * API key se endpoints protect karta hai.
 * 
 * Kaise kaam karta hai:
 * - Har request mein header hona chahiye: x-api-key: tumhara-secret-key
 * - Agar key match nahi hui → 401 Unauthorized
 * - Health endpoint pe auth nahi lagta (monitoring ke liye)
 * 
 * Ye isliye zaroori hai taaki koi random insaan tumhare server se
 * email na bhej sake bina permission ke
 */

import { FastifyRequest, FastifyReply } from "fastify";
import { config } from "../config";

export async function authMiddleware(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  // Agar API_KEY set hi nahi ki .env mein, toh auth skip (development mode)
  if (!config.apiKey) {
    return; // No key set = open access (sirf development mein!)
  }

  const providedKey = request.headers["x-api-key"];

  if (!providedKey || providedKey !== config.apiKey) {
    reply.status(401).send({
      success: false,
      error: "Unauthorized. Sahi API key header mein dalo: x-api-key",
    });
  }
}
