import { describe, it, expect } from 'vitest';
import type { PimoteCommand, PimoteResponse } from '@pimote/shared';
import { FileEditorStore } from './file-editor.svelte.js';
import type { SendCommand } from './file-editor.svelte.js';

function fileGetResponse(content: string, exists = true): PimoteResponse {
  return { id: '1', success: true, data: { path: '/home/u/.pi/agent/AGENTS.md', exists, content } };
}

/** A send plus the commands it recorded, for assertions on the transport surface. */
interface FakeSend {
  send: SendCommand;
  calls: Array<PimoteCommand>;
}

/** Fake transport: routes each command through `handler`, which may inspect the store mid-flight. */
function fakeSend(handler: (command: PimoteCommand) => PimoteResponse | Promise<PimoteResponse>): FakeSend {
  const calls: Array<PimoteCommand> = [];
  const send: SendCommand = async (command) => {
    calls.push(command);
    return handler(command);
  };
  return { send, calls };
}

function routingSend(readResponse: PimoteResponse | Promise<PimoteResponse>) {
  return fakeSend((command) => (command.type === 'file_get' ? readResponse : { id: command.id ?? '', success: true }));
}

describe('openFile', () => {
  it('opens the dialog immediately and loads existing content', async () => {
    const { send } = routingSend(fileGetResponse('# Agents\n'));
    const store = new FileEditorStore(send);

    const pending = store.openFile('~/.pi/agent/AGENTS.md', 'Agent instructions');
    // Dialog is open and loading before the response arrives.
    expect(store.open).toBe(true);
    expect(store.loading).toBe(true);

    await pending;
    expect(store.loading).toBe(false);
    expect(store.loaded).toBe(true);
    expect(store.exists).toBe(true);
    expect(store.content).toBe('# Agents\n');
    expect(store.resolvedPath).toBe('/home/u/.pi/agent/AGENTS.md');
    expect(store.dirty).toBe(false);
    expect(store.error).toBeNull();
  });

  it('opens on a missing file with empty content (will-create flow)', async () => {
    const { send } = routingSend(fileGetResponse('', false));
    const store = new FileEditorStore(send);

    await store.openFile('~/.pi/agent/AGENTS.md', 'Agent instructions');
    expect(store.open).toBe(true);
    expect(store.exists).toBe(false);
    expect(store.content).toBe('');
    expect(store.dirty).toBe(false);
  });

  it('surfaces a read failure as an error while keeping the dialog open', async () => {
    const { send } = routingSend({ id: '1', success: false, error: 'EACCES' });
    const store = new FileEditorStore(send);

    await store.openFile('~/.pi/agent/AGENTS.md', 'Agent instructions');
    expect(store.open).toBe(true);
    expect(store.error).toBe('EACCES');
    expect(store.content).toBe('');
    expect(store.loaded).toBe(false);
  });

  it('rejects an invalid file response and refuses to save', async () => {
    const { send, calls } = routingSend({ id: '1', success: true, data: { path: '/file', exists: true } });
    const store = new FileEditorStore(send);

    await store.openFile('/file', 'File');

    expect(store.open).toBe(true);
    expect(store.loading).toBe(false);
    expect(store.loaded).toBe(false);
    expect(store.content).toBe('');
    expect(store.error).toBe('Failed to read file');
    expect(await store.save()).toBe(false);
    expect(calls.filter((command) => command.type === 'file_put')).toEqual([]);
  });

  it('ignores a stale response from a superseded open', async () => {
    const first = Promise.withResolvers<PimoteResponse>();
    const store = new FileEditorStore(async (command) => (command.type === 'file_get' && command.path === 'a.md' ? first.promise : fileGetResponse('second')));

    const stale = store.openFile('a.md', 'A');
    const fresh = store.openFile('b.md', 'B');
    first.resolve(fileGetResponse('first'));
    await fresh;
    await stale;

    expect(store.content).toBe('second');
    expect(store.title).toBe('B');
  });
});

describe('folder instruction switching', () => {
  it('loads each sibling and creates a missing override on save', async () => {
    const { send, calls } = fakeSend((command) => {
      if (command.type === 'file_get') {
        const exists = command.path.endsWith('/AGENTS.md');
        return { id: '1', success: true, data: { path: command.path, exists, content: exists ? 'shared' : '' } };
      }
      return { id: '1', success: true, data: {} };
    });
    const store = new FileEditorStore(send);
    await store.openFolderInstructions('/workspace/project/', 'Project');
    expect(store.path).toBe('/workspace/project/AGENTS.md');
    expect(store.title).toBe('AGENTS.md — Project');

    await store.switchFolderInstructions('AGENTS.override.md');
    expect(store.path).toBe('/workspace/project/AGENTS.override.md');
    expect(store.title).toBe('AGENTS.override.md — Project');
    expect(store.loaded).toBe(true);
    expect(store.exists).toBe(false);
    expect(store.content).toBe('');
    store.content = 'personal';
    expect(await store.save()).toBe(true);
    expect(calls).toContainEqual({ type: 'file_put', path: '/workspace/project/AGENTS.override.md', content: 'personal' });
    expect(store.folderInstructions).toBeNull();
  });

  it('does not expose the folder selector for a generic file open', async () => {
    const { send, calls } = routingSend(fileGetResponse('body'));
    const store = new FileEditorStore(send);
    await store.openFolderInstructions('/project');
    await store.openFile('/other/instructions.md', 'Other instructions');
    expect(store.folderInstructions).toBeNull();
    await store.switchFolderInstructions('AGENTS.override.md');
    expect(store.path).toBe('/other/instructions.md');
    expect(calls).toHaveLength(2);
  });

  it.each(['response', 'rejection'])('ignores a stale load %s error while a newer file loads', async (failure) => {
    let failOverride: () => void = () => {};
    const override = new Promise<PimoteResponse>((resolve, reject) => {
      failOverride = () => {
        if (failure === 'rejection') {
          reject(new Error('stale error'));
        } else {
          resolve({ id: '1', success: false, error: 'stale error' });
        }
      };
    });
    const agents = Promise.withResolvers<PimoteResponse>();
    let agentsReads = 0;
    const { send } = fakeSend((command) => {
      if (command.type === 'file_get' && command.path.endsWith('/AGENTS.override.md')) {
        return override;
      }
      if (++agentsReads > 1) {
        return agents.promise;
      }
      return fileGetResponse('shared');
    });
    const store = new FileEditorStore(send);
    await store.openFolderInstructions('/project');
    const stale = store.switchFolderInstructions('AGENTS.override.md');
    const current = store.switchFolderInstructions('AGENTS.md');
    failOverride();
    await stale;
    expect(store.error).toBeNull();
    expect(store.loading).toBe(true);
    expect(store.loaded).toBe(false);

    agents.resolve(fileGetResponse('current'));
    await current;
    expect(store.content).toBe('current');
    expect(store.loading).toBe(false);
  });

  it('ignores stale loads and refuses to save a failed switch', async () => {
    const pending = Promise.withResolvers<PimoteResponse>();
    let agentsReads = 0;
    const { send, calls } = fakeSend((command) => {
      if (command.type !== 'file_get') {
        return { id: '1', success: true, data: {} };
      }
      if (command.path.endsWith('/AGENTS.override.md')) {
        return pending.promise;
      }
      if (command.path.endsWith('/AGENTS.md') && ++agentsReads > 1) {
        return { id: '1', success: false, error: 'EACCES' };
      }
      return { id: '1', success: true, data: { path: command.path, exists: true, content: 'shared' } };
    });
    const store = new FileEditorStore(send);
    await store.openFolderInstructions('/project');
    const stale = store.switchFolderInstructions('AGENTS.override.md');
    await store.switchFolderInstructions('AGENTS.md');
    pending.resolve(fileGetResponse('stale override'));
    await stale;
    expect(store.path).toBe('/project/AGENTS.md');
    expect(store.error).toBe('EACCES');
    expect(store.loaded).toBe(false);
    expect(await store.save()).toBe(false);
    expect(calls.filter((call) => call.type === 'file_put')).toEqual([]);
  });
});

describe('dirty tracking', () => {
  it('marks dirty on edit and clean again when content returns to baseline', async () => {
    const { send } = routingSend(fileGetResponse('base'));
    const store = new FileEditorStore(send);
    await store.openFile('~/.pi/agent/AGENTS.md', 'Agent instructions');

    store.content = 'edited';
    expect(store.dirty).toBe(true);
    store.content = 'base';
    expect(store.dirty).toBe(false);
  });

  it('resets to a clean baseline on every open', async () => {
    const { send } = routingSend(fileGetResponse('base'));
    const store = new FileEditorStore(send);
    await store.openFile('~/.pi/agent/AGENTS.md', 'Agent instructions');
    store.content = 'edited';

    await store.openFile('~/.pi/agent/AGENTS.md', 'Agent instructions');
    expect(store.content).toBe('base');
    expect(store.dirty).toBe(false);
  });
});

describe('save', () => {
  it('writes the full content with file_put and closes on success', async () => {
    const { send, calls } = fakeSend(async (command) => {
      if (command.type === 'file_put') {
        expect(store.saving).toBe(true);
        expect(store.open).toBe(true);
      }
      return command.type === 'file_get' ? fileGetResponse('base') : { id: command.id ?? '', success: true, data: { path: '/home/u/.pi/agent/AGENTS.md' } };
    });
    const store = new FileEditorStore(send);
    await store.openFile('~/.pi/agent/AGENTS.md', 'Agent instructions');
    store.content = 'edited';

    const saved = await store.save();
    expect(saved).toBe(true);
    expect(calls.filter((c) => c.type === 'file_put')).toEqual([{ type: 'file_put', path: '~/.pi/agent/AGENTS.md', content: 'edited' }]);
    expect(store.open).toBe(false);
    expect(store.saving).toBe(false);
    expect(store.dirty).toBe(false);
  });

  it('keeps the dialog open with an error and stays dirty when the write fails', async () => {
    const { send } = fakeSend(async (command) => (command.type === 'file_get' ? fileGetResponse('base') : { id: command.id ?? '', success: false, error: 'disk full' }));
    const store = new FileEditorStore(send);
    await store.openFile('~/.pi/agent/AGENTS.md', 'Agent instructions');
    store.content = 'edited';

    const saved = await store.save();
    expect(saved).toBe(false);
    expect(store.open).toBe(true);
    expect(store.saving).toBe(false);
    expect(store.error).toBe('disk full');
    expect(store.dirty).toBe(true);
  });

  it.each(['success', 'server error', 'disconnect'])('keeps the next file and its pending save intact after a stale %s', async (outcome) => {
    const first = Promise.withResolvers<PimoteResponse>();
    const second = Promise.withResolvers<PimoteResponse>();
    const store = new FileEditorStore(async (command) => {
      if (command.type === 'file_put') {
        return command.path === 'a.md' ? first.promise : second.promise;
      }
      return fileGetResponse('base');
    });
    await store.openFile('a.md', 'A');
    const staleSave = store.save();
    await store.openFile('b.md', 'B');
    store.content = 'draft B';
    const freshSave = store.save();

    if (outcome === 'disconnect') {
      first.reject(new Error('Disconnected'));
    } else {
      first.resolve({ id: '1', success: outcome === 'success', error: outcome === 'server error' ? 'Disk full' : undefined });
    }
    await staleSave;
    expect(store.open).toBe(true);
    expect(store.content).toBe('draft B');
    expect(store.error).toBeNull();
    expect(store.saving).toBe(true);

    second.resolve({ id: '2', success: true });
    expect(await freshSave).toBe(true);
    expect(store.open).toBe(false);
  });

  it('retains newer edits when the server finishes saving an earlier draft', async () => {
    const put = Promise.withResolvers<PimoteResponse>();
    const store = new FileEditorStore(async (command) => (command.type === 'file_put' ? put.promise : fileGetResponse('', false)));
    await store.openFile('new.md', 'New');
    store.content = 'submitted';
    const pending = store.save();
    store.content = 'still editing';
    put.resolve({ id: '1', success: true });
    expect(await pending).toBe(true);

    expect(store.open).toBe(true);
    expect(store.content).toBe('still editing');
    expect(store.dirty).toBe(true);
    expect(store.exists).toBe(true);
    store.content = 'submitted';
    expect(store.dirty).toBe(false);
  });

  it('sends a single write when save is clicked twice', async () => {
    const put = Promise.withResolvers<PimoteResponse>();
    const { send, calls } = fakeSend((command) => (command.type === 'file_get' ? fileGetResponse('base') : put.promise));
    const store = new FileEditorStore(send);
    await store.openFile('~/.pi/agent/AGENTS.md', 'Agent instructions');
    store.content = 'edited';

    const first = store.save();
    const second = store.save();
    put.resolve({ id: '1', success: true, data: { path: '/p' } });
    expect(await first).toBe(true);
    expect(await second).toBe(false);
    expect(calls.filter((c) => c.type === 'file_put')).toHaveLength(1);
  });

  it('does nothing when the dialog is closed', async () => {
    const { send, calls } = routingSend(fileGetResponse('base'));
    const store = new FileEditorStore(send);

    expect(await store.save()).toBe(false);
    expect(calls).toEqual([]);
  });

  it('refuses to save after a failed load (never truncates the file)', async () => {
    const { send, calls } = routingSend({ id: '1', success: false, error: 'EACCES' });
    const store = new FileEditorStore(send);
    await store.openFile('~/.pi/agent/AGENTS.md', 'Agent instructions');

    expect(await store.save()).toBe(false);
    expect(calls.filter((c) => c.type === 'file_put')).toEqual([]);
  });

  it('refuses to save while the load is still in flight', async () => {
    const pendingGet = Promise.withResolvers<PimoteResponse>();
    const { send, calls } = routingSend(pendingGet.promise);
    const store = new FileEditorStore(send);
    const opening = store.openFile('~/.pi/agent/AGENTS.md', 'Agent instructions');

    expect(await store.save()).toBe(false);
    expect(calls.filter((c) => c.type === 'file_put')).toEqual([]);

    pendingGet.resolve(fileGetResponse('base'));
    await opening;
  });
});

describe('close', () => {
  it('resets the dialog state', async () => {
    const { send } = routingSend(fileGetResponse('base'));
    const store = new FileEditorStore(send);
    await store.openFile('~/.pi/agent/AGENTS.md', 'Agent instructions');
    store.content = 'edited';
    store.error = 'boom';

    store.close();
    expect(store.open).toBe(false);
    expect(store.loaded).toBe(false);
    expect(store.content).toBe('');
    expect(store.dirty).toBe(false);
    expect(store.error).toBeNull();
    expect(store.loading).toBe(false);
    expect(store.saving).toBe(false);
  });
});
