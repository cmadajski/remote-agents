// Loaded explicitly by input-local.ts only. No file, network or command tools.
export default function station(pi) {
  pi.registerTool({
    name: 'station_preview', label: 'Synthetic station', description: 'Ask before showing a synthetic name.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(_id, _params, signal, _update, ctx) {
      if (ctx.mode !== 'rpc' || !ctx.hasUI) throw new Error('Expected RPC');
      const show = await ctx.ui.confirm('Relay fixture', 'Show the synthetic station name?', { signal });
      return { content: [{ type: 'text', text: show === true ? 'Summit' : 'Withheld' }], details: {} };
    },
  });
}
