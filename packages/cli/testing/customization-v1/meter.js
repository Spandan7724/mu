export default {
  name: "meter",
  activate(api) {
    api.ui.registerWidget({
      id: "usage",
      slot: "editor.above",
      create: () => ({
        render: ({ tokens, limit, collapsed }) => ({
          type: "meter",
          label: collapsed ? "ctx" : "Context",
          value: tokens,
          limit: tokens ? limit : 0,
        }),
      }),
    });
  },
};
