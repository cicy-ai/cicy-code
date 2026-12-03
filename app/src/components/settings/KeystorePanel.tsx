// Copyright 2026 CiCy AI
// SPDX-License-Identifier: Apache-2.0

// KeystorePanel — named secrets (key / value / note) for agents.
//
// This UI is the ONLY place a value is ever entered. The server never returns
// a value to the browser (list = key + note + has_value), so the editor can
// only ever REPLACE a value, never show the stored one. Agents use the
// cicy-keystore skill: list keys + notes, and inject values into a child
// process — never print them.

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Check, Copy, Eye, EyeOff, KeyRound, Loader2, Pencil, Plus, RefreshCw, Search, ShieldCheck, Trash2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import apiService from '../../services/api';
import { copyToClipboard } from '../../lib/utils';
import { useDialogs } from '../ui/Modal';

interface KeystoreItem {
  key: string;
  note: string;
  has_value: boolean;
  updated_at: string;
}

interface Draft {
  oldKey: string; // '' = creating
  key: string;
  value: string;
  note: string;
  replaceValue: boolean; // editing: user chose to type a new value
}

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const KEY_MAX = 64;
export const NOTE_MAX = 500;

function errorText(cause: any): string {
  return cause?.response?.data?.detail || cause?.response?.data?.error || cause?.message || String(cause);
}

function toast(detail: string) {
  window.dispatchEvent(new CustomEvent('show-toast', { detail }));
}

function relativeTime(iso: string, lang: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '—';
  const sec = Math.round((ts - Date.now()) / 1000);
  const rtf = new Intl.RelativeTimeFormat(lang || 'zh-CN', { numeric: 'auto' });
  const abs = Math.abs(sec);
  if (abs < 60) return rtf.format(sec, 'second');
  if (abs < 3600) return rtf.format(Math.round(sec / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(sec / 3600), 'hour');
  if (abs < 86400 * 30) return rtf.format(Math.round(sec / 86400), 'day');
  return new Date(ts).toLocaleDateString(lang || 'zh-CN');
}

// ── shared styles (theme tokens → correct in dark and light) ───────────────
const inputClass = 'w-full rounded-md border border-[var(--dev-border)] bg-[var(--dev-surface-2)] px-3 py-2 text-[12px] text-[var(--dev-text)] outline-none transition-colors placeholder:text-[var(--dev-text-3)] focus:border-[var(--dev-accent)] focus:ring-2 focus:ring-[var(--dev-accent-bg)]';
const ghostButton = 'inline-flex h-8 items-center gap-1.5 rounded-md border border-[var(--dev-border)] px-3 text-[12px] text-[var(--dev-text-2)] transition-colors hover:border-[var(--dev-border-strong)] hover:bg-[var(--dev-hover)] hover:text-[var(--dev-text)] disabled:opacity-40';
const primaryButton = 'inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--dev-accent)] px-3 text-[12px] font-medium text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40';
const iconButton = 'grid h-7 w-7 place-items-center rounded-md text-[var(--dev-text-3)] transition-colors hover:bg-[var(--dev-active)] hover:text-[var(--dev-text)]';

// ── editor modal ───────────────────────────────────────────────────────────

function KeystoreEditor({ draft, existingKeys, saving, serverError, onChange, onSave, onClose }: {
  draft: Draft;
  existingKeys: Set<string>;
  saving: boolean;
  serverError: string;
  onChange: (next: Draft) => void;
  onSave: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation('workspace');
  const [showValue, setShowValue] = useState(false);
  const [touchedKey, setTouchedKey] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);
  const creating = !draft.oldKey;
  const key = draft.key.trim();

  const keyError = !key
    ? t('keystoreKeyRequired', { defaultValue: '请填写 Key' })
    : key.length > KEY_MAX
      ? t('keystoreKeyTooLong', { defaultValue: `Key 最长 ${KEY_MAX} 个字符`, max: KEY_MAX })
      : !KEY_RE.test(key)
        ? t('keystoreKeyInvalid', { defaultValue: '只能用字母、数字、下划线，且不能以数字开头' })
        : key !== draft.oldKey && existingKeys.has(key)
          ? t('keystoreKeyExists', { defaultValue: '这个 Key 已存在' })
          : '';
  const needsValue = creating || draft.replaceValue;
  const valueError = needsValue && draft.value === '' ? t('keystoreValueRequired', { defaultValue: '请填写值' }) : '';
  const noteTooLong = draft.note.length > NOTE_MAX;
  const canSave = !keyError && !valueError && !noteTooLong && !saving;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); onClose(); }
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && canSave) { e.preventDefault(); onSave(); }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [canSave, onClose, onSave]);

  // Keep Tab focus inside the dialog.
  const onTrapTab = (e: React.KeyboardEvent) => {
    if (e.key !== 'Tab' || !cardRef.current) return;
    const nodes = Array.from(cardRef.current.querySelectorAll<HTMLElement>('input, textarea, button:not([disabled])'));
    if (!nodes.length) return;
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };

  const valueLines = draft.value ? draft.value.split('\n').length : 0;

  return createPortal(
    <div
      data-id="keystore-editor-overlay"
      className="fixed inset-0 z-[10000] flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        ref={cardRef}
        data-id="keystore-editor"
        role="dialog"
        aria-modal="true"
        aria-labelledby="keystore-editor-title"
        onKeyDown={onTrapTab}
        className="flex max-h-[88vh] w-full max-w-[560px] flex-col overflow-hidden rounded-xl border border-[var(--dev-border)] bg-[var(--dev-surface)] shadow-[var(--dev-shadow)]"
      >
        <header className="flex items-start gap-3 border-b border-[var(--dev-border)] px-5 py-4">
          <div className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-[var(--dev-accent-bg)] text-[var(--dev-accent)]">
            <KeyRound className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 id="keystore-editor-title" className="text-[14px] font-semibold text-[var(--dev-text)]">
              {creating ? t('keystoreCreateTitle', { defaultValue: '新增密钥' }) : t('keystoreEditTitle', { defaultValue: '编辑密钥' })}
            </h2>
            <p className="mt-0.5 text-[11px] text-[var(--dev-text-3)]">
              {t('keystoreEditorHint', { defaultValue: '值保存后不会再显示，Agent 也看不到，只能通过 cicy-keystore exec 注入到命令的环境变量里。' })}
            </p>
          </div>
          <button data-id="keystore-editor-close" type="button" onClick={onClose} className={iconButton} aria-label={t('keystoreClose', { defaultValue: '关闭' })}>
            <X className="h-4 w-4" />
          </button>
        </header>

        <form
          data-id="keystore-form"
          className="min-h-0 flex-1 space-y-4 overflow-auto px-5 py-4"
          autoComplete="off"
          onSubmit={(e) => { e.preventDefault(); if (canSave) onSave(); }}
        >
          {serverError ? (
            <div data-id="keystore-editor-error" role="alert" className="flex items-start gap-2 rounded-md border border-[var(--dev-live)]/30 bg-[var(--dev-live-bg)] px-3 py-2 text-[12px] text-[var(--dev-live)]">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 break-words">{serverError}</span>
            </div>
          ) : null}

          <div>
            <label htmlFor="keystore-form-key" className="mb-1.5 flex items-center justify-between text-[12px] font-medium text-[var(--dev-text-2)]">
              <span>Key <span className="text-[var(--dev-live)]">*</span></span>
              <span className="font-normal text-[var(--dev-text-3)]">{key.length}/{KEY_MAX}</span>
            </label>
            <input
              id="keystore-form-key"
              data-id="keystore-form-key"
              value={draft.key}
              onChange={(e) => onChange({ ...draft, key: e.target.value })}
              onBlur={() => setTouchedKey(true)}
              placeholder="OPENAI_API_KEY"
              spellCheck={false}
              autoCapitalize="off"
              aria-invalid={touchedKey && !!keyError}
              aria-describedby="keystore-form-key-help"
              className={`${inputClass} font-mono ${touchedKey && keyError ? 'border-[var(--dev-live)]' : ''}`}
              autoFocus={creating}
            />
            <p id="keystore-form-key-help" className={`mt-1 text-[11px] ${touchedKey && keyError ? 'text-[var(--dev-live)]' : 'text-[var(--dev-text-3)]'}`}>
              {touchedKey && keyError
                ? keyError
                : t('keystoreKeyHelp', { defaultValue: '同时作为环境变量名：字母、数字、下划线，不能以数字开头' })}
            </p>
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <label htmlFor="keystore-form-value" className="text-[12px] font-medium text-[var(--dev-text-2)]">
                Value {needsValue ? <span className="text-[var(--dev-live)]">*</span> : null}
              </label>
              {needsValue ? (
                <div className="flex items-center gap-2 text-[11px] text-[var(--dev-text-3)]">
                  {draft.value ? <span data-id="keystore-form-value-stats">{t('keystoreValueStats', { defaultValue: `${draft.value.length} 字符 · ${valueLines} 行`, chars: draft.value.length, lines: valueLines })}</span> : null}
                  <button
                    type="button"
                    data-id="keystore-form-value-toggle"
                    onClick={() => setShowValue((v) => !v)}
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-[var(--dev-hover)] hover:text-[var(--dev-text)]"
                    aria-pressed={showValue}
                  >
                    {showValue ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                    {showValue ? t('keystoreHideValue', { defaultValue: '隐藏' }) : t('keystoreShowValue', { defaultValue: '显示' })}
                  </button>
                </div>
              ) : null}
            </div>

            {needsValue ? (
              <>
                <textarea
                  id="keystore-form-value"
                  data-id="keystore-form-value"
                  value={draft.value}
                  onChange={(e) => onChange({ ...draft, value: e.target.value })}
                  placeholder={t('keystoreValuePlaceholder', { defaultValue: '填写密钥值，支持多行（如证书、私钥）' })}
                  rows={5}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  data-masked={showValue ? 'false' : 'true'}
                  // textarea has no type=password: mask with text-security instead.
                  style={showValue ? undefined : ({ WebkitTextSecurity: 'disc' } as React.CSSProperties)}
                  className={`${inputClass} min-h-[110px] resize-y font-mono leading-5`}
                  autoFocus={!creating}
                />
                {!creating ? (
                  <button
                    type="button"
                    data-id="keystore-form-keep-value"
                    onClick={() => onChange({ ...draft, replaceValue: false, value: '' })}
                    className="mt-1.5 text-[11px] text-[var(--dev-accent)] hover:underline"
                  >
                    {t('keystoreKeepValue', { defaultValue: '不替换，保留原来的值' })}
                  </button>
                ) : null}
              </>
            ) : (
              <div data-id="keystore-form-value-locked" className="flex items-center justify-between gap-3 rounded-md border border-dashed border-[var(--dev-border-strong)] bg-[var(--dev-surface-2)] px-3 py-2.5">
                <span className="flex items-center gap-2 text-[12px] text-[var(--dev-text-2)]">
                  <ShieldCheck className="h-4 w-4 text-[var(--dev-ok)]" />
                  {t('keystoreValueStored', { defaultValue: '已保存的值不可查看' })}
                </span>
                <button
                  type="button"
                  data-id="keystore-form-replace-value"
                  onClick={() => onChange({ ...draft, replaceValue: true })}
                  className={ghostButton}
                >
                  {t('keystoreReplaceValue', { defaultValue: '替换值' })}
                </button>
              </div>
            )}
          </div>

          <div>
            <label htmlFor="keystore-form-note" className="mb-1.5 flex items-center justify-between text-[12px] font-medium text-[var(--dev-text-2)]">
              <span>{t('keystoreNoteLabel', { defaultValue: '说明' })}</span>
              <span className={`font-normal ${noteTooLong ? 'text-[var(--dev-live)]' : 'text-[var(--dev-text-3)]'}`}>{draft.note.length}/{NOTE_MAX}</span>
            </label>
            <textarea
              id="keystore-form-note"
              data-id="keystore-form-note"
              value={draft.note}
              onChange={(e) => onChange({ ...draft, note: e.target.value })}
              rows={3}
              placeholder={t('keystoreNotePlaceholder', { defaultValue: '用途、所属账号、过期时间等。Agent 会看到这段文字，不要写入密钥本身。' })}
              className={`${inputClass} resize-y leading-5`}
            />
          </div>
        </form>

        <footer className="flex items-center justify-between gap-3 border-t border-[var(--dev-border)] bg-[var(--dev-surface-2)] px-5 py-3">
          <span className="hidden text-[11px] text-[var(--dev-text-3)] sm:inline">
            <kbd className="rounded border border-[var(--dev-border)] px-1 font-mono">Ctrl</kbd> + <kbd className="rounded border border-[var(--dev-border)] px-1 font-mono">Enter</kbd> {t('keystoreShortcutSave', { defaultValue: '保存' })}
          </span>
          <div className="ml-auto flex items-center gap-2">
            <button data-id="keystore-form-cancel" type="button" onClick={onClose} className={ghostButton}>
              {t('keystoreCancel', { defaultValue: '取消' })}
            </button>
            <button data-id="keystore-form-save" type="button" onClick={onSave} disabled={!canSave} className={primaryButton}>
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
              {creating ? t('keystoreCreate', { defaultValue: '创建' }) : t('keystoreSave', { defaultValue: '保存' })}
            </button>
          </div>
        </footer>
      </div>
    </div>,
    document.body,
  );
}

// ── panel ──────────────────────────────────────────────────────────────────

export default function KeystorePanel({ active }: { active: boolean }) {
  const { t, i18n } = useTranslation('workspace');
  const { confirm, node: dialogsNode } = useDialogs();
  const [items, setItems] = useState<KeystoreItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [initialDraft, setInitialDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [copied, setCopied] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const { data } = await apiService.listKeystore();
      setItems(Array.isArray(data?.keys) ? data.keys : []);
      setLoaded(true);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { if (active) void load(); }, [active, load]);

  const existingKeys = useMemo(() => new Set(items.map((item) => item.key)), [items]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) => item.key.toLowerCase().includes(q) || item.note.toLowerCase().includes(q));
  }, [items, query]);

  const openEditor = (next: Draft) => {
    setSaveError('');
    setDraft(next);
    setInitialDraft(next);
  };
  const startCreate = () => openEditor({ oldKey: '', key: '', value: '', note: '', replaceValue: false });
  const startEdit = (item: KeystoreItem) => openEditor({ oldKey: item.key, key: item.key, value: '', note: item.note, replaceValue: !item.has_value });

  const isDirty = !!draft && !!initialDraft && (draft.key !== initialDraft.key || draft.value !== '' || draft.note !== initialDraft.note);
  const closeEditor = useCallback(async (force = false) => {
    if (!force && isDirty) {
      const ok = await confirm({
        title: t('keystoreDiscardTitle', { defaultValue: '放弃修改？' }),
        body: t('keystoreDiscardBody', { defaultValue: '填写的内容还没保存，关闭后会丢失。' }),
        danger: true,
        confirmLabel: t('keystoreDiscard', { defaultValue: '放弃' }),
      });
      if (!ok) return;
    }
    setDraft(null); // also drops any typed value from memory
    setInitialDraft(null);
    setSaveError('');
  }, [confirm, isDirty, t]);

  const save = useCallback(async () => {
    if (!draft || saving) return;
    setSaving(true);
    setSaveError('');
    try {
      const key = draft.key.trim();
      const body: { key: string; old_key?: string; value?: string; note: string } = { key, note: draft.note.trim() };
      if (draft.oldKey) body.old_key = draft.oldKey;
      if (draft.value !== '') body.value = draft.value;
      const { data } = await apiService.saveKeystoreKey(body);
      setItems(Array.isArray(data?.keys) ? data.keys : []);
      toast(draft.oldKey
        ? t('keystoreSaved', { defaultValue: `已保存 ${key}`, key })
        : t('keystoreCreated', { defaultValue: `已创建 ${key}`, key }));
      setDraft(null);
      setInitialDraft(null);
    } catch (cause) {
      setSaveError(errorText(cause));
    } finally {
      setSaving(false);
    }
  }, [draft, saving, t]);

  const remove = async (item: KeystoreItem) => {
    const ok = await confirm({
      title: t('keystoreDeleteTitle', { defaultValue: '删除密钥' }),
      body: (
        <span>
          {t('keystoreDeleteBodyPrefix', { defaultValue: '确定删除' })}{' '}
          <code className="rounded bg-black/20 px-1 font-mono">{item.key}</code>
          {t('keystoreDeleteBodySuffix', { defaultValue: '？使用它的命令将无法再获取这个值，此操作不可撤销。' })}
        </span>
      ),
      danger: true,
      confirmLabel: t('keystoreDelete', { defaultValue: '删除' }),
    });
    if (!ok) return;
    try {
      const { data } = await apiService.deleteKeystoreKey(item.key);
      setItems(Array.isArray(data?.keys) ? data.keys : []);
      toast(t('keystoreDeleted', { defaultValue: `已删除 ${item.key}`, key: item.key }));
    } catch (cause) {
      setError(errorText(cause));
    }
  };

  const copyKey = async (key: string) => {
    if (await copyToClipboard(key)) {
      setCopied(key);
      window.setTimeout(() => setCopied((c) => (c === key ? '' : c)), 1500);
    }
  };

  const usageKey = items[0]?.key || 'OPENAI_API_KEY';
  const unsetCount = items.filter((item) => !item.has_value).length;

  return (
    <div data-id="keystore-panel" className="flex h-full flex-col overflow-hidden bg-[var(--dev-bg)]">
      <header data-id="keystore-header" className="shrink-0 space-y-3 border-b border-[var(--dev-border)] px-4 py-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="flex items-center gap-2 text-[14px] font-semibold text-[var(--dev-text)]">
              <KeyRound className="h-4 w-4 text-[var(--dev-accent)]" />
              {t('keystoreTitle', { defaultValue: '密钥库' })}
              {loaded ? <span data-id="keystore-count" className="rounded-full bg-[var(--dev-active)] px-2 py-0.5 text-[11px] font-medium text-[var(--dev-text-2)]">{items.length}</span> : null}
            </h2>
            <p className="mt-1 text-[11px] leading-5 text-[var(--dev-text-3)]">
              {t('keystoreSubtitle', { defaultValue: '值只能在这里填写。Agent 通过 cicy-keystore 技能只能看到 key 和说明，看不到值。' })}
            </p>
          </div>
          <button data-id="keystore-add" type="button" onClick={startCreate} className={`${primaryButton} shrink-0`}>
            <Plus className="h-3.5 w-3.5" />
            {t('keystoreAdd', { defaultValue: '新增密钥' })}
          </button>
        </div>
        <div className="flex items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--dev-text-3)]" />
            <input
              data-id="keystore-search"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('keystoreSearch', { defaultValue: '搜索 Key 或说明' })}
              aria-label={t('keystoreSearch', { defaultValue: '搜索 Key 或说明' })}
              className={`${inputClass} h-8 py-0 pl-8`}
            />
          </div>
          <button data-id="keystore-refresh" type="button" onClick={() => void load()} disabled={loading} className={ghostButton} aria-label={t('keystoreRefresh', { defaultValue: '刷新' })} title={t('keystoreRefresh', { defaultValue: '刷新' })}>
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
        {unsetCount > 0 ? (
          <p data-id="keystore-unset-warning" className="flex items-center gap-1.5 text-[11px] text-[var(--dev-warn)]">
            <AlertTriangle className="h-3.5 w-3.5" />
            {t('keystoreUnsetWarning', { defaultValue: `${unsetCount} 个 Key 还没有值，使用它的命令会失败`, count: unsetCount })}
          </p>
        ) : null}
      </header>

      <div className="min-h-0 flex-1 overflow-auto px-4 py-3">
        {error ? (
          <div data-id="keystore-error" role="alert" className="mb-3 flex items-center justify-between gap-3 rounded-md border border-[var(--dev-live)]/30 bg-[var(--dev-live-bg)] px-3 py-2 text-[12px] text-[var(--dev-live)]">
            <span className="min-w-0 break-words">{error}</span>
            <button type="button" onClick={() => void load()} className="shrink-0 underline">{t('keystoreRetry', { defaultValue: '重试' })}</button>
          </div>
        ) : null}

        {!loaded && loading ? (
          <div data-id="keystore-loading" className="space-y-2" aria-busy="true">
            {[0, 1, 2].map((i) => <div key={i} className="h-14 animate-pulse rounded-lg bg-[var(--dev-skeleton)]" />)}
          </div>
        ) : loaded && items.length === 0 ? (
          <div data-id="keystore-empty" className="flex flex-col items-center rounded-xl border border-dashed border-[var(--dev-border-strong)] px-6 py-10 text-center">
            <div className="grid h-10 w-10 place-items-center rounded-full bg-[var(--dev-accent-bg)] text-[var(--dev-accent)]">
              <KeyRound className="h-5 w-5" />
            </div>
            <p className="mt-3 text-[13px] font-medium text-[var(--dev-text)]">{t('keystoreEmptyTitle', { defaultValue: '还没有密钥' })}</p>
            <p className="mt-1 max-w-[320px] text-[12px] leading-5 text-[var(--dev-text-3)]">{t('keystoreEmpty', { defaultValue: '把 API Key、Token、密码存在这里，Agent 就能在不看到值的情况下使用它们。' })}</p>
            <button type="button" onClick={startCreate} className={`${primaryButton} mt-4`}>
              <Plus className="h-3.5 w-3.5" />
              {t('keystoreAdd', { defaultValue: '新增密钥' })}
            </button>
          </div>
        ) : loaded && filtered.length === 0 ? (
          <div data-id="keystore-no-match" className="rounded-lg border border-[var(--dev-border)] px-4 py-8 text-center text-[12px] text-[var(--dev-text-3)]">
            {t('keystoreNoMatch', { defaultValue: `没有匹配「${query}」的 Key`, query })}
          </div>
        ) : loaded ? (
          <div data-id="keystore-table" role="table" aria-label={t('keystoreTitle', { defaultValue: '密钥库' })} className="overflow-hidden rounded-lg border border-[var(--dev-border)]">
            <div role="row" className="grid grid-cols-[minmax(0,1.2fr)_minmax(0,1.6fr)_72px_84px_64px] items-center gap-3 border-b border-[var(--dev-border)] bg-[var(--dev-surface-2)] px-3 py-2 text-[11px] font-medium text-[var(--dev-text-3)]">
              <span role="columnheader">Key</span>
              <span role="columnheader">{t('keystoreNoteLabel', { defaultValue: '说明' })}</span>
              <span role="columnheader">{t('keystoreStatus', { defaultValue: '状态' })}</span>
              <span role="columnheader">{t('keystoreUpdated', { defaultValue: '更新' })}</span>
              <span role="columnheader" className="sr-only">{t('keystoreActions', { defaultValue: '操作' })}</span>
            </div>
            <ul data-id="keystore-list" className="divide-y divide-[var(--dev-border)]">
              {filtered.map((item) => (
                <li
                  key={item.key}
                  role="row"
                  data-id={`keystore-item-${item.key}`}
                  onDoubleClick={() => startEdit(item)}
                  className="group grid grid-cols-[minmax(0,1.2fr)_minmax(0,1.6fr)_72px_84px_64px] items-center gap-3 bg-[var(--dev-surface)] px-3 py-2.5 transition-colors hover:bg-[var(--dev-hover)]"
                >
                  <div role="cell" className="flex min-w-0 items-center gap-1">
                    <span className="truncate font-mono text-[12px] font-medium text-[var(--dev-text)]" title={item.key}>{item.key}</span>
                    <button
                      type="button"
                      data-id={`keystore-copy-${item.key}`}
                      onClick={() => void copyKey(item.key)}
                      className="grid h-6 w-6 shrink-0 place-items-center rounded text-[var(--dev-text-3)] opacity-0 transition-opacity hover:text-[var(--dev-text)] focus:opacity-100 group-hover:opacity-100"
                      aria-label={t('keystoreCopyKey', { defaultValue: '复制 Key 名' })}
                      title={t('keystoreCopyKey', { defaultValue: '复制 Key 名' })}
                    >
                      {copied === item.key ? <Check className="h-3.5 w-3.5 text-[var(--dev-ok)]" /> : <Copy className="h-3.5 w-3.5" />}
                    </button>
                  </div>
                  <p role="cell" className="min-w-0 truncate text-[12px] text-[var(--dev-text-2)]" title={item.note || undefined}>
                    {item.note || <span className="text-[var(--dev-text-3)]">—</span>}
                  </p>
                  <span role="cell">
                    <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] ${item.has_value ? 'bg-[var(--dev-ok-bg)] text-[var(--dev-ok)]' : 'bg-[var(--dev-warn-bg)] text-[var(--dev-warn)]'}`}>
                      <span className="h-1.5 w-1.5 rounded-full bg-current" />
                      {item.has_value ? t('keystoreSet', { defaultValue: '已设置' }) : t('keystoreUnset', { defaultValue: '未设置' })}
                    </span>
                  </span>
                  <span role="cell" className="truncate text-[11px] text-[var(--dev-text-3)]" title={item.updated_at ? new Date(item.updated_at).toLocaleString(i18n.language) : undefined}>
                    {item.updated_at ? relativeTime(item.updated_at, i18n.language) : '—'}
                  </span>
                  <div role="cell" className="flex items-center justify-end gap-0.5">
                    <button data-id={`keystore-edit-${item.key}`} type="button" onClick={() => startEdit(item)} className={iconButton} aria-label={t('keystoreEdit', { defaultValue: '编辑' })} title={t('keystoreEdit', { defaultValue: '编辑' })}>
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                    <button data-id={`keystore-delete-${item.key}`} type="button" onClick={() => void remove(item)} className={`${iconButton} hover:text-[var(--dev-live)]`} aria-label={t('keystoreDelete', { defaultValue: '删除' })} title={t('keystoreDelete', { defaultValue: '删除' })}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        <section data-id="keystore-usage" className="mt-4 rounded-lg border border-[var(--dev-border)] bg-[var(--dev-surface-2)] px-3 py-3 text-[11px] leading-5 text-[var(--dev-text-3)]">
          <h3 className="mb-1.5 text-[12px] font-medium text-[var(--dev-text-2)]">{t('keystoreUsageTitle', { defaultValue: 'Agent 如何使用' })}</h3>
          <pre className="overflow-x-auto rounded-md bg-[var(--dev-bg)] px-3 py-2 font-mono text-[11px] text-[var(--dev-text-2)]">{`cicy-keystore list\ncicy-keystore exec --env ${usageKey} -- <command>`}</pre>
          <p className="mt-1.5">{t('keystoreUsageHint', { defaultValue: 'exec 把值注入子进程的环境变量，并在其输出中把值替换为 ***。' })}</p>
        </section>
      </div>

      {draft ? (
        <KeystoreEditor
          draft={draft}
          existingKeys={existingKeys}
          saving={saving}
          serverError={saveError}
          onChange={setDraft}
          onSave={() => void save()}
          onClose={() => void closeEditor()}
        />
      ) : null}
      {dialogsNode}
    </div>
  );
}
