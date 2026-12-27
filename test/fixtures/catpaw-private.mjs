import pan from "@catpaw/pan";

// 依赖 @catpaw/* 私有包的源：本宿主加载不了，应标「不兼容」而不是崩掉
export default {
  meta: { key: "privdemo", name: "私有演示", type: 3 },
  api: async (fastify) => {
    fastify.post("/home", async () => ({ class: [] }));
  },
};
