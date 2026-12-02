export const HOST_API_VERSION = 1;

export function assertMethods(value, name, methods) {
  if (!value || methods.some((method) => typeof value[method] !== 'function')) {
    throw new TypeError(name + ' must implement: ' + methods.join(', ') + '.');
  }
}

export function cancellationPoint(signal) {
  if (signal?.aborted) {
    throw Object.assign(new Error('Collection cancelled at a safe checkpoint.'), { code: 'COLLECTION_CANCELLED' });
  }
}

export function validateIdentity(identity) {
  const { device, account, environment, shop } = identity ?? {};
  for (const [name, value] of Object.entries({ deviceKey: device?.deviceKey, accountKey: account?.accountKey,
    environmentKey: environment?.environmentKey, shopKey: shop?.shopKey })) {
    if (typeof value !== 'string' || !value.trim() || value.length > 200) throw new TypeError(name + ' is required.');
  }
  if (!Array.isArray(account.shopKeys) || account.shopKeys.some((key) => typeof key !== 'string' || !key.trim())) {
    throw new TypeError('account.shopKeys must be an array of shop identifiers.');
  }
  if (environment.deviceKey !== device.deviceKey || environment.accountKey !== account.accountKey
      || !account.shopKeys?.includes(shop.shopKey)) {
    throw Object.assign(new Error('Account, device, environment and shop bindings do not match.'), { code: 'ENVIRONMENT_BINDING_MISMATCH' });
  }
  if (!Number.isSafeInteger(environment.revision) || environment.revision < 1) throw new TypeError('Environment revision must be positive.');
  if ([device.status, account.status, environment.status, shop.status].some((status) => status !== 'active')) {
    throw Object.assign(new Error('Device, account, environment and shop must be active.'), { code: 'ENVIRONMENT_DISABLED' });
  }
  // Return identifiers only. Never propagate credentials or local Profile paths to modules.
  return {
    device: { deviceKey: device.deviceKey, status: device.status },
    account: { accountKey: account.accountKey, shopKeys: [...account.shopKeys], status: account.status },
    environment: { environmentKey: environment.environmentKey, deviceKey: device.deviceKey,
      accountKey: account.accountKey, revision: environment.revision, status: environment.status },
    shop: { shopKey: shop.shopKey, displayName: shop.displayName, status: shop.status },
  };
}

// Diagnostic text from external dependencies is not suitable for persistence.
export function describeFailure(error) {
  const code = typeof error?.code === 'string' && /^[A-Z0-9_-]{1,80}$/.test(error.code)
    ? error.code : 'COLLECTION_FAILED';
  return { code, message: code === 'COLLECTION_CANCELLED' ? 'Collection cancelled at a safe checkpoint.'
    : 'Collection failed. Check the recorded error code and stage.' };
}
