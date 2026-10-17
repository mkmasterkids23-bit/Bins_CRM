import React, { useEffect, useRef, useState } from 'react';
import {
  Sparkles,
  Send,
  Loader2,
  CalendarDays,
  ShieldCheck,
  Info,
  Bot,
  User as UserIcon,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { ChatbotMessage } from '../types';
import { broadcastDataChanged } from '../utils/liveSync';

interface ScheduleChatbotPageProps {
  /** Lets the chatbot hand the user off to the calendar view. */
  onOpenMeeting?: (meetingId: number) => void;
  /** Bumped by the parent when meetings change, so answers refresh. */
  refreshKey?: number;
}

let messageCounter = 0;
const nextId = () => `msg-${++messageCounter}`;

/**
 * CRM chatbot page.
 *
 * Security note: this UI only sends natural language to
 * POST /api/chatbot/scheduling. The server resolves the logged-in user from the
 * JWT and routes the request through the same permission-checked service
 * actions the REST routes use, so the assistant can never read or write data
 * the employee is not allowed to see.
 */
export const ScheduleChatbotPage: React.FC<ScheduleChatbotPageProps> = ({
  onOpenMeeting,
  refreshKey,
}) => {
  const { authFetch, user } = useAuth();
  const [messages, setMessages] = useState<ChatbotMessage[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const bottomRef = useRef<HTMLDivElement>(null);

  const isAdmin = user?.role === 'admin';

  // Role-aware starter prompts from the server.
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await authFetch('/api/chatbot/suggestions');
        if (res.ok && active) {
          const data = await res.json();
          setSuggestions(data.suggestions || []);
        }
      } catch {
        /* suggestions are optional */
      }
    })();
    return () => {
      active = false;
    };
  }, [authFetch]);

  // Keep the thread in sync when meetings change elsewhere in the app.
  useEffect(() => {
    if (refreshKey) {
      /* parent-driven refresh hook; conversation history is intentionally kept */
    }
  }, [refreshKey]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, sending]);

  const sendMessage = async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || sending) return;

    setInput('');
    setMessages((prev) => [
      ...prev,
      { id: nextId(), role: 'user', text: trimmed, createdAt: Date.now() },
    ]);
    setSending(true);

    try {
      const res = await authFetch('/api/chatbot/scheduling', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: trimmed }),
      });

      const data = await res.json();

      if (!res.ok) {
        setMessages((prev) => [
          ...prev,
          {
            id: nextId(),
            role: 'bot',
            text: data.error || 'I could not process that request.',
            createdAt: Date.now(),
          },
        ]);
        return;
      }

      setMessages((prev) => [
        ...prev,
        {
          id: nextId(),
          role: 'bot',
          text: data.reply,
          meetingIds: data.meetingIds || [],
          mutated: Boolean(data.mutated),
          changed: data.changed,
          createdAt: Date.now(),
        },
      ]);

      // The assistant may have changed data - refresh the affected views. A
      // meeting change also notifies the calendar; everything else broadcasts
      // its exact scope so only the affected list refetches.
      if (data.mutated) {
        const scope = data.changed || 'all';
        if (scope === 'meetings' || scope === 'all') {
          window.dispatchEvent(new CustomEvent('crm:meetings-changed'));
        }
        broadcastDataChanged(scope === 'meetings' ? 'all' : scope);
      }
    } catch (err: any) {
      setMessages((prev) => [
        ...prev,
        {
          id: nextId(),
          role: 'bot',
          text: err.message || 'Network error. Please try again.',
          createdAt: Date.now(),
        },
      ]);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="border-b border-slate-200 dark:border-slate-700 pb-4">
        <h1 className="flex items-center gap-2 text-xl font-bold tracking-tight text-slate-900 dark:text-white">
          <Sparkles className="h-5 w-5 text-indigo-600 dark:text-indigo-400" />
          CRM Assistant
        </h1>
        <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
          Ask about clients, employees, schedule, tasks, deals, complaints or analytics - and make
          changes like adding tasks, notes and rules. Answers are limited to what you are
          authorized to see.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
        <div className="flex h-[620px] flex-col rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xs lg:col-span-2">
          <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800/60 px-4 py-3">
            <span className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-indigo-600 dark:text-indigo-400">
              <Bot className="h-3.5 w-3.5" /> Conversation
            </span>
            {messages.length > 0 && (
              <button
                onClick={() => setMessages([])}
                className="text-[11px] font-semibold text-slate-400 dark:text-slate-500 transition-colors hover:text-slate-600 dark:hover:text-slate-300"
              >
                Clear chat
              </button>
            )}
          </div>

          <div className="flex-1 space-y-3 overflow-y-auto p-4">
            {messages.length === 0 && (
              <div className="flex h-full flex-col items-center justify-center py-10 text-center">
                <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 dark:bg-indigo-500/10">
                  <Sparkles className="h-6 w-6 text-indigo-600 dark:text-indigo-400" />
                </div>
                <p className="mt-3 text-sm font-bold text-slate-800 dark:text-slate-100">
                  Hi {user?.name?.split(' ')[0] || 'there'}!
                </p>
                <p className="mt-1 max-w-sm text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                  I answer questions about your whole CRM and can act on them - add tasks and notes,
                  update clients, resolve complaints, manage your meetings.
                </p>
                <div className="mt-4 flex flex-wrap justify-center gap-1.5">
                  {suggestions.slice(0, 5).map((s) => (
                    <button
                      key={s}
                      onClick={() => sendMessage(s)}
                      className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 px-2.5 py-1 text-[11px] font-medium text-slate-600 dark:text-slate-300 transition-colors hover:border-indigo-200 hover:bg-indigo-50 dark:hover:bg-indigo-500/10 hover:text-indigo-700 dark:hover:text-indigo-300"
                    >
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {messages.map((msg) => (
              <div key={msg.id} className={`flex gap-2.5 ${msg.role === 'user' ? 'justify-end' : ''}`}>
                {msg.role === 'bot' && (
                  <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-indigo-600">
                    <Bot className="h-3.5 w-3.5 text-white" />
                  </span>
                )}
                <div
                  className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 text-sm leading-relaxed ${
                    msg.role === 'user'
                      ? 'rounded-br-sm bg-indigo-600 text-white'
                      : 'rounded-bl-sm bg-slate-50 dark:bg-slate-800/50 text-slate-800'
                  }`}
                >
                  <p className="whitespace-pre-line">{msg.text}</p>
                  {msg.mutated && (
                    <p className="mt-1.5 text-[10px] font-semibold uppercase tracking-wide text-emerald-600 dark:text-emerald-400">
                      {msg.changed === 'meetings' ? 'Calendar updated' : 'Changes saved'}
                    </p>
                  )}
                  {msg.role === 'bot' && (msg.meetingIds?.length ?? 0) > 0 && onOpenMeeting && (
                    <button
                      onClick={() => onOpenMeeting(msg.meetingIds![0])}
                      className="mt-1.5 inline-flex items-center gap-1 rounded-lg bg-white dark:bg-slate-900 px-2 py-1 text-[10px] font-semibold text-indigo-700 dark:text-indigo-300 ring-1 ring-indigo-200 dark:ring-indigo-500/30 transition-colors hover:bg-indigo-50 dark:hover:bg-indigo-500/10"
                    >
                      <CalendarDays className="h-3 w-3" />
                      View on calendar
                    </button>
                  )}
                </div>
                {msg.role === 'user' && (
                  <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-slate-200 dark:bg-slate-700">
                    <UserIcon className="h-3.5 w-3.5 text-slate-600 dark:text-slate-300" />
                  </span>
                )}
              </div>
            ))}

            {sending && (
              <div className="flex gap-2.5">
                <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-indigo-600">
                  <Bot className="h-3.5 w-3.5 text-white" />
                </span>
                <div className="flex items-center gap-2 rounded-2xl rounded-bl-sm bg-slate-50 dark:bg-slate-800/50 px-3.5 py-2.5 text-xs text-slate-500 dark:text-slate-400">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-600 dark:text-indigo-400" />
                  Working on it...
                </div>
              </div>
            )}

            <div ref={bottomRef} />
          </div>

          <div className="border-t border-slate-100 dark:border-slate-800/60 p-3">
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') sendMessage(input);
                }}
                placeholder="e.g. Add a task to call Restaurant ABC tomorrow"
                className="flex-1 rounded-xl border border-slate-200 dark:border-slate-700 px-3 py-2.5 text-sm focus:border-indigo-500 focus:outline-none"
              />
              <button
                onClick={() => sendMessage(input)}
                disabled={sending || !input.trim()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2.5 text-xs font-semibold text-white transition-colors hover:bg-indigo-700 disabled:opacity-40"
              >
                {sending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Send className="h-3.5 w-3.5" />
                )}
                Send
              </button>
            </div>
          </div>
        </div>

        <div className="space-y-4">
          <div className="rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 shadow-xs">
            <p className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" /> Your access
            </p>
            <p className="mt-2 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
              You are signed in as <span className="font-bold">{user?.name}</span> (
              {isAdmin ? 'Administrator' : 'Employee'}).
            </p>
            <ul className="mt-2 space-y-1 text-[11px] text-slate-500 dark:text-slate-400">
              <li>- You only see clients, tasks and meetings within your access.</li>
              <li>- Notifications and reminders reach only the right people.</li>
              {isAdmin ? (
                <li>- As an admin you can also reassign clients, manage routing rules and automations, and schedule or move meetings.</li>
              ) : (
                <li>- Reassigning clients and managing rules require an admin.</li>
              )}
            </ul>
          </div>

          <div className="rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 shadow-xs">
            <p className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">
              <Info className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" /> Try asking
            </p>
            <div className="mt-2 space-y-1.5">
              {suggestions.map((s) => (
                <button
                  key={s}
                  onClick={() => sendMessage(s)}
                  className="block w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 px-2.5 py-1.5 text-left text-[11px] font-medium text-slate-600 dark:text-slate-300 transition-colors hover:border-indigo-200 hover:bg-indigo-50 dark:hover:bg-indigo-500/10 hover:text-indigo-700 dark:hover:text-indigo-300"
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
