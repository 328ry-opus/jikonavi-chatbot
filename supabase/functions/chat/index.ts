/**
 * Jikonavi Chat Edge Function
 * Proxies user messages to Gemini API with FAQ knowledge base.
 * Stores chat logs in Supabase.
 */
import { serve } from "https://deno.land/std@0.208.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  CHAT_AI_LIMITS,
  EntryBodyError,
  isOverEntryLimit,
  isValidSessionId,
  readEntryJson,
  sanitizeConversationHistory,
} from "../_shared/public-entry-guard.ts";
import { logMessage } from "./chat-log.ts";
import { corsHeaders } from "./cors.ts";
import { callGemini } from "./gemini-stream.ts";

// ── Rate limiting (simple in-memory) ──────────────────────
const rateLimitMap = new Map<string, { count: number; resetAt: number }>();
const RATE_LIMIT = 20; // messages per hour
const RATE_WINDOW = 60 * 60 * 1000; // 1 hour

function checkRateLimit(sessionId: string): boolean {
  const now = Date.now();
  const entry = rateLimitMap.get(sessionId);
  if (!entry || now > entry.resetAt) {
    rateLimitMap.set(sessionId, { count: 1, resetAt: now + RATE_WINDOW });
    return true;
  }
  if (entry.count >= RATE_LIMIT) return false;
  entry.count++;
  return true;
}

// ── Main handler ──────────────────────────────────────────
serve(async (req) => {
  const origin = req.headers.get('origin') || '';
  const headers = corsHeaders(origin);

  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers });
  }

  if (req.method !== 'POST') {
    return new Response('Method not allowed', { status: 405, headers });
  }

  try {
    const body = await readEntryJson(req);
    const { session_id, user_name, message, conversation_history } = body;

    if (!isValidSessionId(session_id) || typeof message !== 'string' || !message) {
      return new Response(
        JSON.stringify({ error: 'session_id and message are required' }),
        { status: 400, headers: { ...headers, 'Content-Type': 'application/json' } },
      );
    }

    // Enforce input length
    const sanitizedMessage = message.slice(0, 500);
    const senderName = typeof user_name === 'string' ? user_name.slice(0, 50) : '';

    // Rate limit check
    if (!checkRateLimit(session_id)) {
      return new Response(
        JSON.stringify({ error: '質問の上限に達しました。しばらく時間をおいてからお試しください。' }),
        { status: 429, headers: { ...headers, 'Content-Type': 'application/json' } },
      );
    }

    // The session limit above is per worker and the sender picks the id, so the limit
    // that protects the AI budget is counted in the database.
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
    const limiter = createClient(Deno.env.get('SUPABASE_URL') ?? '', serviceKey);
    const overLimit = await isOverEntryLimit({
      consume: (args) => limiter.rpc('consume_public_entry_limit', args),
      req,
      scope: 'chat',
      limits: CHAT_AI_LIMITS,
      pepper: serviceKey,
      whenUnavailable: 'block',
    });
    if (overLimit) {
      return new Response(
        JSON.stringify({ error: '質問の上限に達しました。しばらく時間をおいてからお試しください。' }),
        { status: 429, headers: { ...headers, 'Content-Type': 'application/json' } },
      );
    }

    // Log user message (async, don't await)
    logMessage(session_id, senderName, 'user', sanitizedMessage, 'ai_question');

    // Call Gemini with streaming
    const geminiStream = await callGemini(sanitizedMessage, sanitizeConversationHistory(conversation_history));

    // Wrap stream to capture full assistant response for DB logging
    let fullResponse = '';
    const reader = geminiStream.getReader();
    const loggingStream = new ReadableStream({
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          // Log the complete assistant response to DB
          if (fullResponse.trim()) {
            logMessage(session_id, senderName, 'assistant', fullResponse.trim(), 'ai_response');
          }
          return;
        }
        // Capture text chunks for logging
        const chunk = new TextDecoder().decode(value);
        for (const line of chunk.split('\n')) {
          if (!line.startsWith('data: ') || line.includes('[DONE]')) continue;
          try {
            const parsed = JSON.parse(line.slice(6));
            if (parsed?.text) fullResponse += parsed.text;
          } catch { /* skip */ }
        }
        controller.enqueue(value);
      },
    });

    return new Response(loggingStream, {
      headers: {
        ...headers,
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      },
    });
  } catch (err) {
    if (err instanceof EntryBodyError) {
      return new Response(
        JSON.stringify({ error: err.message }),
        { status: err.status, headers: { ...headers, 'Content-Type': 'application/json' } },
      );
    }
    console.error('Chat function error:', err);
    return new Response(
      JSON.stringify({ error: 'Internal server error' }),
      { status: 500, headers: { ...headers, 'Content-Type': 'application/json' } },
    );
  }
});
