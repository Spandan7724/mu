export default {
  name: "legacy",
  activate(api) {
    api.registerRenderer("read", { render: ({ args }) => [`Reading ${args.path}`] });
  },
};
