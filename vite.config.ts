import { defineConfig } from 'vite';

export default defineConfig({
  // 使用相對資源路徑，讓同一份 dist 可部署在 GitHub Pages 的 /water-drop/ 子路徑。
  base: './',
});
