// Trusted, opt-in modules only. No ambient access to the ledger, repair client or file paths.
export function createEcosystemRegistry(modules = [], reserved = []) {
  const tools = new Map();
  function register({ name, description, parameters, execute }) {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(name) || typeof name !== 'string'
        || typeof execute !== 'function' || !description || parameters?.type !== 'object') {
      throw new TypeError('Invalid ecosystem tool');
    }
    if (reserved.includes(name) || tools.has(name)) throw new Error('Duplicate tool ' + name);
    tools.set(name, { schema: structuredClone({ type: 'function', function: { name, description, parameters } }), execute });
  }
  for (const install of modules) install(register);
  return {
    register,
    has: (name) => tools.has(name),
    listSchemas: () => structuredClone([...tools.values()].map(({ schema }) => schema)),
    async execute(name, args) {
      if (!tools.has(name)) throw new Error('Unknown ecosystem tool ' + name);
      return structuredClone(await tools.get(name).execute(structuredClone(args)));
    },
  };
}
