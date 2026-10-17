import React, { useEffect, useRef, useState } from 'react';
import {
  Sparkles,
  Send,
  Loader2,
  CalendarDays,
  ShieldCheck,
  Bot,
  X,
  Maximize2,
  Minimize2,
  User as UserIcon,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { ChatbotMessage } from '../types';
import { broadcastDataChanged } from '../utils/liveSync';

interface ScheduleAssistantWidgetProps {
  /** Opens the meeting on the Schedule calendar. */
  onOpenMeeting?: (meetingId: number) => void;
}

let messageCounter = 0;
const nextId = () => `w-${++messageCounter}`;

/**
 * Floating CRM Assistant.
 *
 * Deliberately NOT a menu item: it docks to the bottom-right corner and is
 * reachable from every screen. Same security model as before - the widget only
 * posts natural language to POST /api/chatbot/scheduling, and the server routes
 * it through the same permission-checked service actions the REST routes use.
 */
export const ScheduleAssistantWidget: React.FC<ScheduleAssistantWidgetProps> = ({
  onOpenMeeting,
}) => {
  const { authFetch, user } = useAuth();
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [messages, setMessages] = useState<ChatbotMessage[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [suggestions, setSuggestions] = useState<string[]>([]);

  const bodyRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const isAdmin = user?.role === 'admin';

  // Role-aware starter prompts from the server.
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await authFetch('/api/chatbot/suggestions');
        if (res.ok && active) setSuggestions((await res.json()).suggestions || []);
      } catch {
        /* suggestions are optional */
      }
    })();
    return () => {
      active = false;
    };
  }, [authFetch]);

  useEffect(() => {
    if (open && bodyRef.current) {
      bodyRef.current.scrollTo({ top: bodyRef.current.scrollHeight, behavior: 'smooth' });
    }
  }, [messages, sending, open]);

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

      setMessages((prev) => [
        ...prev,
        {
          id: nextId(),
          role: 'bot',
          text: res.ok ? data.reply : data.error || 'I could not process that request.',
          meetingIds: data.meetingIds || [],
          mutated: Boolean(data.mutated),
          changed: data.changed,
          createdAt: Date.now(),
        },
      ]);

      // The assistant may have changed data - let open views refresh. Meeting
      // changes also notify the schedule calendar; everything else broadcasts
      // the exact scope so only the affected list refetches.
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

  const toggleOpen = () => {
    setOpen((v) => !v);
    setTimeout(() => inputRef.current?.focus(), 60);
  };

  return (
    <>
      {/* Launcher */}
      <button
        onClick={toggleOpen}
        id="schedule-assistant-launcher"
        title="CRM Assistant"
        aria-label="Open CRM Assistant"
        className="fixed bottom-5 right-5 z-40 flex h-14 w-14 items-center justify-center rounded-full bg-gradient-to-br from-indigo-600 to-purple-600 text-white shadow-xl shadow-indigo-500/30 transition-transform hover:scale-105 focus:outline-none focus:ring-4 focus:ring-indigo-200"
      >
        {open ? <X className="h-6 w-6" /> : <Sparkles className="h-6 w-6" />}
      </button>

      {/* Panel */}
      {open && (
        <div
          className={`fixed bottom-24 right-5 z-40 flex flex-col overflow-hidden rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-2xl ${
            expanded ? 'w-[560px] h-[680px]' : 'w-[380px] h-[560px]'
          }`}
        >
          <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800/60 bg-gradient-to-r from-indigo-600 to-purple-600 px-4 py-3 text-white">
            <span className="flex items-center gap-2 text-sm font-bold">
              <Bot className="h-4 w-4" />
              CRM Assistant
            </span>
            <div className="flex items-center gap-1">
              <button
                onClick={() => setExpanded((v) => !v)}
                className="rounded-lg p-1.5 transition-colors hover:bg-white/20"
                title={expanded ? 'Shrink' : 'Expand'}
              >
                {expanded ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
              </button>
              <button
                onClick={() => setMessages([])}
                className="rounded-lg px-2 py-1 text-[11px] font-semibold transition-colors hover:bg-white/20"
              >
                Clear
              </button>
            </div>
          </div>

          <div ref={bodyRef} className="flex-1 space-y-3 overflow-y-auto bg-slate-50 dark:bg-slate-800/50 p-3">
            {messages.length === 0 && (
              <div className="flex h-full flex-col items-center justify-center py-6 text-center">
                <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-indigo-100 dark:bg-indigo-500/15">
                  <Sparkles className="h-5 w-5 text-indigo-600 dark:text-indigo-400" />
                </div>
                <p className="mt-2.5 text-sm font-bold text-slate-800 dark:text-slate-100">
                  Hi {user?.name?.split(' ')[0] || 'there'}!
                </p>
                <p className="mt-1 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                  Ask about clients, employees, schedule, tasks, deals, complaints or analytics -
                  and make changes like adding tasks or notes. I only show what you are allowed to see.
                </p>
                <div className="mt-3 flex flex-wrap justify-center gap-1.5">
                  {suggestions.slice(0, 4).map((s) => (
                    <button
                      key={s}
                      onClick={() => sendMessage(s)}
                      className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-[11px] font-medium text-slate-600 dark:text-slate-300 transition-colors hover:border-indigo-300 dark:hover:border-indigo-500/40 hover:bg-indigo-50 dark:hover:bg-indigo-500/10 hover:text-indigo-700 dark:hover:text-indigo-300"
                    >
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {messages.map((msg) => (
              <div key={msg.id} className={`flex gap-2 ${msg.role === 'user' ? 'justify-end' : ''}`}>
                {msg.role === 'bot' && (
                  <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-indigo-600">
                    <Bot className="h-3 w-3 text-white" />
                  </span>
                )}
                <div
                  className={`max-w-[85%] rounded-2xl px-3 py-2 text-xs leading-relaxed ${
                    msg.role === 'user'
                      ? 'rounded-br-sm bg-indigo-600 text-white'
                      : 'rounded-bl-sm border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800'
                  }`}
                >
                  <p className="whitespace-pre-line">{msg.text}</p>
                  {msg.mutated && (
                    <p className="mt-1 text-[9px] font-bold uppercase tracking-wide text-emerald-600 dark:text-emerald-400">
                      {msg.changed === 'meetings' ? 'Calendar updated' : 'Changes saved'}
                    </p>
                  )}
                  {msg.role === 'bot' && (msg.meetingIds?.length ?? 0) > 0 && onOpenMeeting && (
                    <button
                      onClick={() => {
                        onOpenMeeting(msg.meetingIds![0]);
                        setOpen(false);
                      }}
                      className="mt-1.5 inline-flex items-center gap-1 rounded-lg bg-indigo-50 dark:bg-indigo-500/10 px-2 py-1 text-[10px] font-semibold text-indigo-700 dark:text-indigo-300 transition-colors hover:bg-indigo-100 dark:hover:bg-indigo-500/15"
                    >
                      <CalendarDays className="h-3 w-3" /> View on calendar
                    </button>
                  )}
                </div>
                {msg.role === 'user' && (
                  <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-slate-200 dark:bg-slate-700">
                    <UserIcon className="h-3 w-3 text-slate-600 dark:text-slate-300" />
                  </span>
                )}
              </div>
            ))}

            {sending && (
              <div className="flex gap-2">
                <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-indigo-600">
                  <Bot className="h-3 w-3 text-white" />
                </span>
                <div className="flex items-center gap-2 rounded-2xl rounded-bl-sm border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-[11px] text-slate-500 dark:text-slate-400">
                  <Loader2 className="h-3 w-3 animate-spin text-indigo-600 dark:text-indigo-400" />
                  Working on it...
                </div>
              </div>
            )}
          </div>

          <div className="border-t border-slate-100 dark:border-slate-800/60 p-2.5">
            <div className="mb-2 flex items-center gap-1.5 text-[10px] text-slate-400 dark:text-slate-500">
              <ShieldCheck className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
              {isAdmin
                ? 'Admin - can update clients, tasks and rules'
                : 'Employee - your clients and tasks'}
            </div>
            <div className="flex items-center gap-2">
              <input
                ref={inputRef}
                type="text"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') sendMessage(input);
                }}
                placeholder="Ask anything, or add a task..."
                className="flex-1 rounded-xl border border-slate-200 dark:border-slate-700 px-3 py-2 text-xs focus:border-indigo-500 focus:outline-none"
              />
              <button
                onClick={() => sendMessage(input)}
                disabled={sending || !input.trim()}
                className="flex items-center gap-1 rounded-xl bg-indigo-600 px-3 py-2 text-[11px] font-semibold text-white transition-colors hover:bg-indigo-700 disabled:opacity-40"
              >
                {sending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Send className="h-3.5 w-3.5" />
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};

