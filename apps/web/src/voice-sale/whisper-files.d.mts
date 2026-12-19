declare const manifest: {
  revision: string;
  files: Record<string, { bytes: number; sha256: string }>;
};
export default manifest;
