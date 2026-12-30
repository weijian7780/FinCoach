import { Directory, File, Paths } from 'expo-file-system';
import * as Print from 'expo-print';
import * as Sharing from 'expo-sharing';

export type GeneratedExportFile = {
  uri: string;
  size: number | null;
  mimeType: 'text/csv' | 'application/pdf';
};

/** One export of one account. Its file has a folder of its own, so two exports of the same period
 * can never write to, share or delete each other's file. */
export type ExportJob = {
  /** The account that generated the file; no other account may see or share it. */
  ownerId: string;
  exportId: string;
};

export type CurrentGeneratedExport = GeneratedExportFile & ExportJob & {
  fileName: string;
  format: 'csv' | 'pdf';
};

let currentExport: CurrentGeneratedExport | null = null;

// Goes up at every sign-in, sign-out or change of account, but not when a login is renewed. Slow
// work remembers the number it started with, so it notices even when the same person is back.
let signIns = 0;
let signedIn: string | null | undefined;
export function currentSignIn() {
  return signIns;
}

// Exports hold personal financial data, so each one is deleted from the cache
// once it is replaced or the user finishes with it.
function discardExport(uri: string, platform: ExportFilePlatform) {
  try {
    platform.remove(uri);
  } catch (error) {
    console.warn('A previous export file could not be removed from the cache.', error);
  }
}

export function setCurrentExport(file: CurrentGeneratedExport, platform: ExportFilePlatform = defaultPlatform) {
  if (currentExport && currentExport.uri !== file.uri) discardExport(currentExport.uri, platform);
  currentExport = file;
}

/** True while this very export, and not a newer one, is the one being held. */
export function isExportHeld(job: ExportJob) {
  return currentExport?.exportId === job.exportId && currentExport.ownerId === job.ownerId;
}

/** The user is done with this export. A newer one is left alone. */
export function finishExport(job: ExportJob | null, platform: ExportFilePlatform = defaultPlatform) {
  if (job && isExportHeld(job)) clearCurrentExport(platform);
}

/** Pass the signed-in user's id to get only an export that account made. */
export function getCurrentExport(ownerId?: string | null) {
  if (ownerId === undefined) return currentExport;
  return ownerId && currentExport?.ownerId === ownerId ? currentExport : null;
}

/** Call whenever the session changes. Deletes a held export that belongs to anyone other than
 * this user (or to nobody signed in), e.g. after sign-out or switching accounts. */
export function clearCurrentExportUnlessOwner(ownerId: string | null, platform: ExportFilePlatform = defaultPlatform) {
  if (ownerId !== signedIn) {
    signedIn = ownerId;
    signIns += 1;
  }
  if (currentExport && (!ownerId || currentExport.ownerId !== ownerId)) clearCurrentExport(platform);
}

export function clearCurrentExport(platform: ExportFilePlatform = defaultPlatform) {
  if (currentExport) discardExport(currentExport.uri, platform);
  currentExport = null;
}

export type ExportFilePlatform = {
  writeText: (job: ExportJob, fileName: string, content: string) => { uri: string; size: number | null };
  readBytes: (uri: string) => Promise<ArrayBuffer>;
  printHtml: (html: string) => Promise<{ uri: string; numberOfPages?: number }>;
  moveToExports: (uri: string, job: ExportJob, fileName: string) => Promise<{ uri: string; size: number | null }>;
  isSharingAvailable: () => Promise<boolean>;
  share: (
    uri: string,
    options: { mimeType: string; dialogTitle: string },
  ) => Promise<void>;
  remove: (uri: string) => void;
  /** Android may clear the cache while the app is open. */
  exists?: (uri: string) => boolean;
};

let removedLeftovers = false;

function exportDirectory({ ownerId, exportId }: ExportJob) {
  if (!removedLeftovers) {
    removedLeftovers = true;
    // The app was closed while it held these, so nobody can open them any more.
    try {
      const leftovers = new Directory(Paths.cache, 'fincoach-exports');
      if (leftovers.exists) leftovers.delete();
    } catch (error) {
      console.warn('Export files of an earlier session could not be removed from the cache.', error);
    }
  }
  const directory = new Directory(Paths.cache, 'fincoach-exports', ownerId, exportId);
  directory.create({ idempotent: true, intermediates: true });
  return directory;
}

const defaultPlatform: ExportFilePlatform = {
  writeText(job, fileName, content) {
    const file = new File(exportDirectory(job), fileName);
    try {
      file.create({ overwrite: true, intermediates: true });
      file.write(content);
    } catch (error) {
      // For example a full disk: half of a private file must not stay behind.
      discardExport(file.uri, defaultPlatform);
      throw error;
    }
    return { uri: file.uri, size: file.size };
  },
  readBytes(uri) {
    return new File(uri).arrayBuffer();
  },
  printHtml(html) {
    return Print.printToFileAsync({
      html,
      width: 595,
      height: 842,
    });
  },
  async moveToExports(uri, job, fileName) {
    const file = new File(uri);
    // move() updates file.uri to the new location.
    await file.move(new File(exportDirectory(job), fileName), { overwrite: true });
    return { uri: file.uri, size: file.size };
  },
  isSharingAvailable() {
    return Sharing.isAvailableAsync();
  },
  async share(uri, options) {
    await Sharing.shareAsync(uri, options);
  },
  remove(uri) {
    const file = new File(uri);
    if (file.exists) file.delete();
  },
  exists(uri) {
    return new File(uri).exists;
  },
};

export function writeCsvExport(
  job: ExportJob,
  fileName: string,
  content: string,
  platform: ExportFilePlatform = defaultPlatform,
): GeneratedExportFile {
  const file = platform.writeText(job, fileName, content);
  return { ...file, mimeType: 'text/csv' };
}

export async function writePdfExport(
  html: string,
  platform: ExportFilePlatform = defaultPlatform,
): Promise<GeneratedExportFile> {
  const file = await platform.printHtml(html);
  return { uri: file.uri, size: null, mimeType: 'application/pdf' };
}

/** Printing names the PDF with a random UUID; move it so the shared file keeps
 * the export name shown to the user and its real size is known. */
export async function writeNamedPdfExport(
  job: ExportJob,
  fileName: string,
  html: string,
  platform: ExportFilePlatform = defaultPlatform,
): Promise<GeneratedExportFile> {
  const printed = await platform.printHtml(html);
  try {
    const file = await platform.moveToExports(printed.uri, job, fileName);
    return { ...file, mimeType: 'application/pdf' };
  } catch (error) {
    discardExport(printed.uri, platform);
    throw error;
  }
}

export function readExportFileBytes(
  uri: string,
  platform: ExportFilePlatform = defaultPlatform,
) {
  return platform.readBytes(uri);
}

export async function shareExportFile(
  file: GeneratedExportFile,
  platform: ExportFilePlatform = defaultPlatform,
  /** Asked last of all, because the user may have signed out while sharing was being prepared. */
  isStillWanted: () => boolean = () => true,
) {
  if (!(await platform.isSharingAvailable())) {
    throw new Error('Sharing is not available on this device.');
  }
  if (!isStillWanted() || (platform.exists && !platform.exists(file.uri))) {
    throw new Error('This export file is no longer on the device. Generate the export again.');
  }
  await platform.share(file.uri, {
    mimeType: file.mimeType,
    dialogTitle: 'Share FinCoach export',
  });
}

export function removeCachedExport(
  uri: string,
  platform: ExportFilePlatform = defaultPlatform,
) {
  platform.remove(uri);
}
