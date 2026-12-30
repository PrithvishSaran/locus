import { openFile } from "../actions";

/** Thumbnails that open the picture in the side panel. */
export function Pictures({ ids, srcs = ids?.map((i) => `/api/images/${i}`) ?? [] }: { ids?: string[]; srcs?: string[] }) {
  return (
    <div className="pictures">
      {srcs.map((s) => (
        <button key={s.slice(-60)} type="button" disabled={s.startsWith("data:")} title="Open" onClick={() => openFile({ name: "Picture", url: s, kind: "image" })}>
          <img src={s} alt="Attached picture" loading="lazy" />
        </button>
      ))}
    </div>
  );
}
