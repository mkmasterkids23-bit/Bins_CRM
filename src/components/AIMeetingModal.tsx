import React, { useState } from 'react';
import { FileText, Sparkles, CheckCircle2, ListChecks, X, Loader2, ArrowRight } from 'lucide-react';
import { useAuth } from '../context/AuthContext';

interface AIMeetingModalProps {
  isOpen: boolean;
  onClose: () => void;
  leadId: number;
  leadName: string;
  onSummarySaved: () => void;
}

export const AIMeetingModal: React.FC<AIMeetingModalProps> = ({
  isOpen,
  onClose,
  leadId,
  leadName,
  onSummarySaved,
}) => {
  const { authFetch } = useAuth();
  const [notesText, setNotesText] = useState('');
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<any | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!isOpen) return null;

  const handleSummarize = async () => {
    if (!notesText.trim()) {
      setError('Please provide raw meeting notes or call transcripts.');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await authFetch('/api/ai/summarize-meeting', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          leadId,
          notesText,
        }),
      });

      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || 'Failed to summarize meeting');
      }

      const data = await res.json();
      setResult(data);
      onSummarySaved();
    } catch (err: any) {
      setError(err.message || 'Error processing meeting notes');
    } finally {
      setLoading(false);
    }
  };

  const getSentimentBadge = (sentiment: string) => {
    const s = sentiment?.toLowerCase();
    if (s === 'positive') {
      return <span className="rounded-md bg-emerald-100 dark:bg-emerald-500/15 px-2 py-0.5 text-xs font-bold text-emerald-800 dark:text-emerald-200">Positive Sentiment 🟢</span>;
    }
    if (s === 'negative') {
      return <span className="rounded-md bg-rose-100 dark:bg-rose-500/15 px-2 py-0.5 text-xs font-bold text-rose-800 dark:text-rose-200">Hesitant / Negative 🔴</span>;
    }
    return <span className="rounded-md bg-amber-100 dark:bg-amber-500/15 px-2 py-0.5 text-xs font-bold text-amber-800 dark:text-amber-200">Neutral Sentiment 🟡</span>;
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4">
      <div className="relative w-full max-w-2xl rounded-2xl bg-white dark:bg-slate-900 p-6 shadow-2xl border border-slate-100 dark:border-slate-800/60 flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800/60 pb-3 mb-4">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-purple-50 dark:bg-purple-500/10 text-purple-600 dark:text-purple-400">
              <FileText className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-base font-bold text-slate-900 dark:text-white">AI Meeting Summarizer & Task Extractor</h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Turn unstructured call transcripts and notes into a structured briefing on the deal log
              </p>
            </div>
          </div>
          <button onClick={onClose} className="rounded-lg p-1.5 text-slate-400 dark:text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-700">
            <X className="h-4 w-4" />
          </button>
        </div>

        {error && (
          <div className="mb-4 rounded-xl bg-red-50 dark:bg-red-500/10 p-3 text-xs text-red-700 dark:text-red-300 border border-red-100">
            {error}
          </div>
        )}

        <div className="space-y-4 overflow-y-auto flex-1 pr-1">
          {!result ? (
            <div className="space-y-3">
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200">
                Paste Raw Meeting Notes / Call Transcript
              </label>
              <textarea
                rows={8}
                value={notesText}
                onChange={(e) => setNotesText(e.target.value)}
                placeholder="e.g. Call with CTO Mark. They loved the analytics speed but expressed concern regarding SOC2 type 2 audit reports. Agreed to send pricing breakdown by Friday and arrange a follow-up call next Tuesday with security architect..."
                className="w-full rounded-xl border border-slate-200 dark:border-slate-700 p-3 text-xs text-slate-800 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-purple-500 focus:outline-none leading-relaxed"
              />

              <div className="flex justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-xl px-4 py-2 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleSummarize}
                  disabled={loading || !notesText.trim()}
                  className="inline-flex items-center gap-2 rounded-xl bg-purple-600 px-4 py-2 text-xs font-semibold text-white shadow-xs hover:bg-purple-700 disabled:opacity-50 transition-colors"
                >
                  {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
                  <span>Summarize & Extract Tasks</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-4 animate-in fade-in duration-150">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-bold text-slate-700 dark:text-slate-200">Analysis Result:</span>
                  {getSentimentBadge(result.sentiment)}
                </div>
                <span className="text-xs font-bold text-emerald-600 dark:text-emerald-400 flex items-center gap-1">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  Saved to Deal Log
                </span>
              </div>

              {/* Executive Summary */}
              <div className="rounded-xl bg-slate-50 dark:bg-slate-800/50 p-4 border border-slate-100 dark:border-slate-800/60 space-y-1">
                <h4 className="text-[11px] font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500">Executive Summary</h4>
                <p className="text-xs text-slate-800 dark:text-slate-100 leading-relaxed">{result.summary}</p>
              </div>

              {/* Discussion Points */}
              <div className="rounded-xl border border-slate-100 dark:border-slate-800/60 bg-white dark:bg-slate-900 p-4 space-y-2">
                <h4 className="text-[11px] font-bold uppercase tracking-wider text-indigo-600 dark:text-indigo-400">
                  Key Discussion Points
                </h4>
                <ul className="space-y-1 text-xs text-slate-700 dark:text-slate-200">
                  {result.keyPoints?.map((pt: string, idx: number) => (
                    <li key={idx} className="flex items-start gap-2">
                      <span className="text-indigo-600 dark:text-indigo-400 font-bold">•</span>
                      <span>{pt}</span>
                    </li>
                  ))}
                </ul>
              </div>

              {/* Action items pulled out of the notes — suggestions only, never
                  inserted into the task list. Someone has to add them. */}
              {result.actionItems?.length > 0 && (
                <div className="rounded-xl border border-purple-100 bg-purple-50/30 p-4 space-y-2">
                  <div className="flex items-center justify-between">
                    <h4 className="text-[11px] font-bold uppercase tracking-wider text-purple-700 dark:text-purple-300 flex items-center gap-1.5">
                      <ListChecks className="h-3.5 w-3.5" />
                      <span>Suggested Next Steps</span>
                    </h4>
                    <span className="text-[10px] font-semibold text-purple-600 dark:text-purple-400">Not added to your tasks</span>
                  </div>
                  <div className="space-y-2 pt-1">
                    {result.actionItems.map((item: any, idx: number) => (
                      <div key={idx} className="flex items-center justify-between rounded-lg bg-white dark:bg-slate-900 p-2.5 text-xs border border-purple-100 shadow-2xs">
                        <span className="font-medium text-slate-800 dark:text-slate-100">{item.title}</span>
                        <span className="rounded bg-slate-100 dark:bg-slate-800 px-2 py-0.5 text-[10px] font-semibold text-slate-600 dark:text-slate-300">
                          {item.dueDate ? `Due: ${item.dueDate}` : 'No date'}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="flex justify-end pt-3">
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-xl bg-slate-900 px-5 py-2 text-xs font-semibold text-white hover:bg-slate-800 transition-colors"
                >
                  Done
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
