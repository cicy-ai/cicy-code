import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: any) => (typeof opts === 'object' && opts?.defaultValue) || key,
    i18n: { language: 'zh-CN' },
  }),
}));

const api = vi.hoisted(() => ({
  listKeystore: vi.fn(),
  saveKeystoreKey: vi.fn(),
  deleteKeystoreKey: vi.fn(),
}));
vi.mock('../../services/api', () => ({ default: api }));

// Resolve every confirm() as "yes" and render nothing.
const dialogs = vi.hoisted(() => ({ confirm: vi.fn(async () => true) }));
vi.mock('../ui/Modal', () => ({ useDialogs: () => ({ confirm: dialogs.confirm, prompt: vi.fn(), node: null }) }));

import KeystorePanel from './KeystorePanel';

const listed = [
  { key: 'OPENAI_KEY', note: 'OpenAI prod', has_value: true, updated_at: new Date().toISOString() },
  { key: 'TG_API_HASH', note: 'Telegram app', has_value: false, updated_at: '' },
];
const q = (id: string) => document.querySelector(`[data-id="${id}"]`) as HTMLElement | null;
const findId = (id: string) => waitFor(() => { const el = q(id); if (!el) throw new Error(`${id} not rendered`); return el; });

beforeEach(() => {
  vi.clearAllMocks();
  dialogs.confirm.mockResolvedValue(true);
  api.listKeystore.mockResolvedValue({ data: { keys: listed } });
  api.saveKeystoreKey.mockResolvedValue({ data: { keys: listed } });
  api.deleteKeystoreKey.mockResolvedValue({ data: { keys: listed.slice(1) } });
});

describe('<KeystorePanel /> list', () => {
  it('shows keys in a table with note, status, count and an unset warning', async () => {
    render(<KeystorePanel active />);
    expect(await screen.findByText('OPENAI_KEY')).toBeInTheDocument();
    expect(screen.getByText('OpenAI prod')).toBeInTheDocument();
    expect(within(q('keystore-item-OPENAI_KEY')!).getByText('已设置')).toBeInTheDocument();
    expect(within(q('keystore-item-TG_API_HASH')!).getByText('未设置')).toBeInTheDocument();
    expect(q('keystore-count')).toHaveTextContent('2');
    expect(q('keystore-unset-warning')).toBeInTheDocument();
  });

  it('filters by key or note', async () => {
    render(<KeystorePanel active />);
    await screen.findByText('OPENAI_KEY');
    fireEvent.change(q('keystore-search')!, { target: { value: 'telegram' } });
    expect(q('keystore-item-OPENAI_KEY')).not.toBeInTheDocument();
    expect(q('keystore-item-TG_API_HASH')).toBeInTheDocument();
    fireEvent.change(q('keystore-search')!, { target: { value: 'nothing-here' } });
    expect(q('keystore-no-match')).toBeInTheDocument();
  });

  it('shows an empty state with a create action', async () => {
    api.listKeystore.mockResolvedValue({ data: { keys: [] } });
    render(<KeystorePanel active />);
    expect(await findId('keystore-empty')).toBeInTheDocument();
  });
});

describe('<KeystorePanel /> editor modal', () => {
  it('creates a key with a masked multi-line value', async () => {
    api.listKeystore.mockResolvedValue({ data: { keys: [] } });
    render(<KeystorePanel active />);
    await findId('keystore-empty');
    fireEvent.click(q('keystore-add')!);
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');

    const save = q('keystore-form-save') as HTMLButtonElement;
    fireEvent.change(q('keystore-form-key')!, { target: { value: 'GH_TOKEN' } });
    expect(save).toBeDisabled(); // a new key needs a value

    const value = q('keystore-form-value') as HTMLTextAreaElement;
    expect(value.tagName).toBe('TEXTAREA');
    expect(value.dataset.masked).toBe('true');
    fireEvent.click(q('keystore-form-value-toggle')!);
    expect(value.dataset.masked).toBe('false');
    fireEvent.change(value, { target: { value: 'line1\nline2' } });
    expect(q('keystore-form-value-stats')).toHaveTextContent('11');
    fireEvent.change(q('keystore-form-note')!, { target: { value: '  GitHub bot  ' } });
    fireEvent.click(save);

    await waitFor(() => expect(api.saveKeystoreKey).toHaveBeenCalledWith({ key: 'GH_TOKEN', value: 'line1\nline2', note: 'GitHub bot' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('validates key names and duplicates', async () => {
    render(<KeystorePanel active />);
    await screen.findByText('OPENAI_KEY');
    fireEvent.click(q('keystore-add')!);
    fireEvent.change(q('keystore-form-value')!, { target: { value: 'x' } });
    const key = q('keystore-form-key')!;
    fireEvent.change(key, { target: { value: '1-bad' } });
    fireEvent.blur(key);
    expect(key).toHaveAttribute('aria-invalid', 'true');
    expect(q('keystore-form-save')).toBeDisabled();
    fireEvent.change(key, { target: { value: 'OPENAI_KEY' } });
    expect(screen.getByText('这个 Key 已存在')).toBeInTheDocument();
    expect(q('keystore-form-save')).toBeDisabled();
  });

  it('editing keeps the stored value unless the user chooses to replace it', async () => {
    render(<KeystorePanel active />);
    await screen.findByText('OPENAI_KEY');
    fireEvent.click(q('keystore-edit-OPENAI_KEY')!);
    expect(q('keystore-form-value')).not.toBeInTheDocument(); // stored value is locked, never shown
    expect(q('keystore-form-value-locked')).toBeInTheDocument();
    fireEvent.change(q('keystore-form-note')!, { target: { value: 'new note' } });
    fireEvent.click(q('keystore-form-save')!);
    await waitFor(() => expect(api.saveKeystoreKey).toHaveBeenLastCalledWith({ key: 'OPENAI_KEY', old_key: 'OPENAI_KEY', note: 'new note' }));

    fireEvent.click(q('keystore-edit-OPENAI_KEY')!);
    fireEvent.click(q('keystore-form-replace-value')!);
    expect(q('keystore-form-save')).toBeDisabled(); // chose to replace → must type it
    fireEvent.change(q('keystore-form-value')!, { target: { value: 'rotated' } });
    fireEvent.click(q('keystore-form-save')!);
    await waitFor(() => expect(api.saveKeystoreKey).toHaveBeenLastCalledWith({ key: 'OPENAI_KEY', old_key: 'OPENAI_KEY', value: 'rotated', note: 'OpenAI prod' }));
  });

  it('Ctrl+Enter saves and Escape asks before discarding a typed value', async () => {
    render(<KeystorePanel active />);
    await screen.findByText('OPENAI_KEY');
    fireEvent.click(q('keystore-add')!);
    fireEvent.change(q('keystore-form-key')!, { target: { value: 'NEW_ONE' } });
    fireEvent.change(q('keystore-form-value')!, { target: { value: 'v' } });

    dialogs.confirm.mockResolvedValueOnce(false);
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(dialogs.confirm).toHaveBeenCalled());
    expect(screen.getByRole('dialog')).toBeInTheDocument(); // declined → stays open

    fireEvent.keyDown(document, { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(api.saveKeystoreKey).toHaveBeenCalledWith({ key: 'NEW_ONE', value: 'v', note: '' }));
  });

  it('shows a server error inside the modal and keeps it open', async () => {
    api.saveKeystoreKey.mockRejectedValueOnce({ response: { data: { detail: 'note too long (max 500 characters)' } } });
    render(<KeystorePanel active />);
    await screen.findByText('OPENAI_KEY');
    fireEvent.click(q('keystore-edit-OPENAI_KEY')!);
    fireEvent.click(q('keystore-form-save')!);
    expect(await screen.findByText('note too long (max 500 characters)')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});

describe('<KeystorePanel /> delete', () => {
  it('confirms, then deletes', async () => {
    render(<KeystorePanel active />);
    await screen.findByText('OPENAI_KEY');
    fireEvent.click(q('keystore-delete-OPENAI_KEY')!);
    await waitFor(() => expect(api.deleteKeystoreKey).toHaveBeenCalledWith('OPENAI_KEY'));
    await waitFor(() => expect(q('keystore-item-OPENAI_KEY')).not.toBeInTheDocument());
  });

  it('does nothing when the confirm is cancelled', async () => {
    dialogs.confirm.mockResolvedValueOnce(false);
    render(<KeystorePanel active />);
    await screen.findByText('OPENAI_KEY');
    fireEvent.click(q('keystore-delete-OPENAI_KEY')!);
    await waitFor(() => expect(dialogs.confirm).toHaveBeenCalled());
    expect(api.deleteKeystoreKey).not.toHaveBeenCalled();
  });
});
