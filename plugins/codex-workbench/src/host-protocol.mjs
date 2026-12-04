// Transport-only replacement for DSH Typert registration. Original service classes,
// methods and UI behavior remain in the transferred module.
export const hostProtocol = {
  Remote() {},
  RemoteError: class extends Error { constructor(code, message) { super(message); this.code = code; } },
  principalOf: invocation => invocation?.kind === 'owner' ? undefined : invocation?.principal,
  TypertRemoteService: class { constructor(ctx, name) {
    this.ctx = ctx;
    if (typeof ctx.provide === 'function') ctx.provide(name, this);
    else if (ctx._remoteServices) ctx._remoteServices[name] = this;
  } },
};
