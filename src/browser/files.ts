export type PickedFile = { label: string; path: string; fsPath: string };

export type PickFilesRequest = {
  acceptedFileExtensions?: string[];
  allowMultiple?: boolean;
  kind?: "file" | "directory";
  imagesOnly?: boolean;
  pickerTitle?: string;
};

function openBrowserFilePicker({
  allowMultiple = true,
  acceptedFileExtensions,
  imagesOnly,
}: PickFilesRequest): Promise<File[]> {
  return new Promise((resolve, reject) => {
    const input = document.createElement("input");
    let settled = false;

    function cleanup(): void {
      input.removeEventListener("cancel", handleCancel);
      input.removeEventListener("change", handleChange);
      input.remove();
    }

    function finish(files: File[]): void {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(files);
    }

    function fail(error: unknown): void {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(error);
    }

    function handleCancel(): void {
      finish([]);
    }

    function handleChange(): void {
      finish(Array.from(input.files ?? []));
    }

    input.type = "file";
    input.multiple = allowMultiple;
    if (imagesOnly) {
      input.accept = "image/*";
    } else if (acceptedFileExtensions?.length) {
      input.accept = acceptedFileExtensions
        .map((ext) => `.${ext.replace(/^\./, "")}`)
        .join(",");
    }
    Object.assign(input.style, {
      height: "1px",
      left: "-9999px",
      opacity: "0",
      position: "fixed",
      top: "0",
      width: "1px",
    });
    input.addEventListener("cancel", handleCancel);
    input.addEventListener("change", handleChange);
    document.body.append(input);

    try {
      input.click();
    } catch (error) {
      fail(error);
    }
  });
}

export async function pickBrowserFiles(
  options: PickFilesRequest,
): Promise<PickedFile[]> {
  const files = await openBrowserFilePicker(options);
  if (files.length === 0) {
    return [];
  }

  const uploadUrl = new URL("/__backend/upload", window.location.href);
  const formData = new FormData();

  for (const file of files) {
    formData.append("files", file, file.name || "upload");
  }

  const response = await fetch(uploadUrl, {
    method: "POST",
    body: formData,
  });

  if (!response.ok) {
    throw new Error(`Upload failed: ${response.status} ${response.statusText}`);
  }

  return (await response.json()).files;
}
