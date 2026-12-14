import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "CloudFn Lite · 轻量云函数",
  description: "创建、发布和调用你的 JavaScript 云函数。独立执行沙箱、版本回滚与实时调试。",
  icons: {
    icon: [
      { url: "/favicon.svg?v=cf-a1", type: "image/svg+xml" },
      { url: "/brand/favicon-32.png?v=cf-a1", type: "image/png", sizes: "32x32" },
      { url: "/brand/favicon-16.png?v=cf-a1", type: "image/png", sizes: "16x16" },
    ],
    shortcut: "/favicon.svg?v=cf-a1",
    apple: "/brand/apple-touch-icon.png?v=cf-a1",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN">
      <body className="antialiased">{children}</body>
    </html>
  );
}
