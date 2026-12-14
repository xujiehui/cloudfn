/** Absolute path to this package's shared brand assets. For Node.js build tools. */
export declare const brandAssetsDirectory: string;
/** Approved asset filenames, including the usage guidelines and font attribution. */
export declare const brandFiles: readonly string[];
/** Resolve a known asset filename. Throws if the filename is not in brandFiles. */
export declare function brandAsset(filename: string): string;
