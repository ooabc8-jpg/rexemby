import _axios from "axios";
import { load } from "cheerio";
import CryptoJS from "crypto-js";

// 测试用的 CatPawOpen 单源：不访问外网，全部返回本地上游（CATPAW_TEST_UPSTREAM）的内容。
// 覆盖 axios / cheerio / crypto-js 依赖、server.db、server.inject、reply.header、多线路、多集与单集。
const UPSTREAM = String(process.env.CATPAW_TEST_UPSTREAM || "").replace(/\/+$/, "");
const TOKEN = String(process.env.CATPAW_TEST_TOKEN || "");

const CLASSES = [
  { type_id: "1", type_name: "电影" },
  { type_id: "2", type_name: "剧集" },
];

const MOVIES = [
  { vod_id: "m1", vod_name: "测试电影一", vod_pic: UPSTREAM + "/poster.png", vod_remarks: "7.8", vod_year: "2024" },
];
const SERIES = [
  { vod_id: "s1", vod_name: "测试剧集一", vod_pic: UPSTREAM + "/poster.png", vod_remarks: "全12集", vod_year: "2025" },
  { vod_id: "s2", vod_name: "测试短片二", vod_pic: UPSTREAM + "/poster.png", vod_remarks: "HD", vod_year: "2023" },
  { vod_id: "s3", vod_name: "测试剧集三", vod_pic: UPSTREAM + "/poster.png", vod_remarks: "全8集", vod_year: "2022" },
];

function pageOf(list, page, pageSize) {
  const p = Math.max(1, Number(page) || 1);
  const slice = list.slice((p - 1) * pageSize, p * pageSize);
  return { page: p, pagecount: Math.ceil(list.length / pageSize) || 1, limit: pageSize, total: list.length, list: slice };
}

async function init(inReq) {
  await inReq.server.db.setObjectDefault("/demo", { inited: true, sig: CryptoJS.MD5("catpaw-demo").toString() });
  return {};
}

async function home(inReq, reply) {
  const cfg = await inReq.server.db.getObjectDefault("/demo", {});
  if (!cfg || !cfg.inited) throw new Error("db not inited");
  // 验证 server.inject 链式调用能回源到自己的路由
  const r = await inReq.server.inject().post("/detail").payload({ id: ["m1"] });
  const got = r.json();
  if (r.statusCode !== 200 || !got || !Array.isArray(got.list) || !got.list.length) throw new Error("inject failed");
  reply.header("x-demo", "1");
  return { class: CLASSES, filters: {} };
}

async function category(inReq) {
  const id = String(inReq.body?.id || "");
  const page = inReq.body?.page || 1;
  if (id === "1") return pageOf(MOVIES, page, 2);
  if (id === "2") return pageOf(SERIES, page, 2);
  return { page: 1, pagecount: 1, limit: 2, total: 0, list: [] };
}

async function detail(inReq) {
  const ids = !Array.isArray(inReq.body?.id) ? [inReq.body?.id] : inReq.body.id;
  const list = [];
  for (const raw of ids) {
    const id = String(raw || "");
    if (id === "m1") {
      const $ = load("<div id='desc'>一部用来测试的演示电影</div>");
      list.push({
        vod_id: "m1", vod_name: "测试电影一", vod_pic: UPSTREAM + "/poster.png", vod_year: "2024", type_name: "动作",
        vod_content: $("#desc").text(), vod_play_from: "演示线路", vod_play_url: "正片$movie1",
      });
    } else if (id === "s1") {
      list.push({
        vod_id: "s1", vod_name: "测试剧集一", vod_pic: UPSTREAM + "/poster.png", vod_year: "2025", type_name: "剧情",
        vod_content: "两集演示剧集", vod_play_from: "线路A$$$线路B",
        vod_play_url: "第1集 上$ep-s1-1#第2集 下$ep-s1-2$$$第1集$other-s1-1",
      });
    } else if (id === "s2") {
      list.push({
        vod_id: "s2", vod_name: "测试短片二", vod_pic: UPSTREAM + "/poster.png", vod_year: "2023", vod_content: "单集短片",
        vod_play_from: "演示线路", vod_play_url: "正片$movie2",
      });
    } else if (id === "s3") {
      list.push({
        vod_id: "s3", vod_name: "测试剧集三", vod_pic: UPSTREAM + "/poster.png", vod_year: "2022", vod_content: "两集剧集",
        vod_play_from: "演示线路", vod_play_url: "第1集$ep-s3-1#第2集$ep-s3-2",
      });
    }
  }
  return { list };
}

async function play(inReq) {
  const id = String(inReq.body?.id || "");
  const headers = { "x-test-token": TOKEN };
  if (id === "movie1" || id === "movie2") {
    return { parse: 0, url: UPSTREAM + "/movie.mp4", header: headers };
  }
  if (/^ep-s\d+-\d+$/.test(id)) {
    const url = UPSTREAM + "/live/master.m3u8";
    return { parse: 0, url, header: headers, urls: [{ name: "超清", url, headers }] };
  }
  return { parse: 1, url: UPSTREAM + "/watch/page", header: headers };
}

async function search(inReq) {
  const wd = String(inReq.body?.wd || "").trim();
  const page = inReq.body?.page || 1;
  if (!wd) return { page: 1, pagecount: 1, limit: 20, total: 0, list: [] };
  const all = wd.includes("测试") ? [MOVIES[0], SERIES[0]] : [];
  return pageOf(all, page, 20);
}

export default {
  meta: { key: "demo", name: "演示猫源", type: 3 },
  api: async (fastify) => {
    fastify.post("/init", init);
    fastify.post("/home", home);
    fastify.post("/category", category);
    fastify.post("/detail", detail);
    fastify.post("/play", play);
    fastify.post("/search", search);
  },
  check: async (server) => server.db.getObjectDefault("/demo", {}),
};
