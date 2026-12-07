import { createHmac } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { issueDispatch, consumeDispatch } from './dispatch-binding.mjs';

const prefix = 'conversation-v1:';

// Both endpoints require host-supplied context, never values copied from model
// arguments. This proves that context's binding, not MCP panel provenance or
// child-to-parent conversation resolution.
function scopedConfiguration(config, { workspacePaths, conversationId }) {
  if (typeof conversationId !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(conversationId)) {
    throw new Error('Expected trusted conversation id');
  }
  if (!Array.isArray(workspacePaths) || workspacePaths.length !== 1) {
    throw new Error('Expected a single workspace');
  }
  const root = workspacePaths[0];
  if (typeof root !== 'string' || !isAbsolute(root) ||
      realpathSync(root) !== root || !lstatSync(root).isDirectory() ||
      !Array.isArray(config?.roots) || !config.roots.includes(root)) {
    throw new Error('Unknown canonical workspace');
  }
  if (!Buffer.isBuffer(config.key) || config.key.length < 32) {
    throw new Error('Private key buffer required');
  }
  // JSON tuple encoding prevents ambiguous identity boundaries. No token signed
  // with the base project-only key is ever issued, nested, or accepted here.
  const key = createHmac('sha256', config.key)
    .update(JSON.stringify(['conversation-dispatch/key/v1', root, conversationId, config.toolName]))
    .digest();
  return { ...config, key, roots: [root] };
}

export function issueConversationDispatch(config, context, now = Date.now()) {
  const scoped = scopedConfiguration(config, context);
  return prefix + issueDispatch(scoped, context, now);
}

export function consumeConversationDispatch(config, context, now = Date.now()) {
  const scoped = scopedConfiguration(config, context);
  const stamp = context.args?.stamp;
  if (typeof stamp !== 'string' || !stamp.startsWith(prefix) || stamp.length > 16_384) {
    throw new Error('Expected conversation-scoped stamp');
  }
  const verified = consumeDispatch(scoped, {
    toolName: context.toolName,
    args: { ...context.args, stamp: stamp.slice(prefix.length) },
  }, now);
  // Transport metadata only: deliberately not inserted into tool arguments.
  return { ...verified, conversationId: context.conversationId };
}
