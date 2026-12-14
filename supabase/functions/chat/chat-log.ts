/**
 * Stores the conversation (chat_sessions / chat_messages).
 */
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

// ── Log to DB ─────────────────────────────────────────────
export async function logMessage(
  sessionId: string,
  userName: string,
  role: string,
  content: string,
  messageType: string,
) {
  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !supabaseKey) return;

    const supabase = createClient(supabaseUrl, supabaseKey);

    // Upsert session
    await supabase.from('chat_sessions').upsert(
      {
        session_id: sessionId,
        user_name: userName,
        started_at: new Date().toISOString(),
        message_count: 1,
        used_ai: messageType === 'ai_response' || messageType === 'ai_question',
      },
      { onConflict: 'session_id', ignoreDuplicates: false },
    );

    // Increment message count
    await supabase.rpc('increment_chat_message_count', { p_session_id: sessionId });

    // Insert message
    await supabase.from('chat_messages').insert({
      session_id: sessionId,
      role,
      content,
      message_type: messageType,
    });
  } catch (err) {
    console.error('Log error:', err);
    // Don't fail the response if logging fails
  }
}
