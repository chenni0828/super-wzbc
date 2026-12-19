import { CircleX, Star } from "lucide-react";

interface Props {
  wrong: boolean;
  favorite: boolean;
  onWrong: (active: boolean) => void;
  onFavorite: (active: boolean) => void;
}

export function QuestionFilterButtons({ wrong, favorite, onWrong, onFavorite }: Props) {
  return (
    <div className="qb-filter-buttons" role="group" aria-label="题目标记筛选">
      <button type="button" className="qb-filter-icon" title="仅错题" aria-label="仅错题"
        aria-pressed={wrong} onClick={() => onWrong(!wrong)}>
        <CircleX size={17} strokeWidth={1.9} aria-hidden="true" />
        <span>仅错题</span>
      </button>
      <button type="button" className="qb-filter-icon" title="仅收藏" aria-label="仅收藏"
        aria-pressed={favorite} onClick={() => onFavorite(!favorite)}>
        <Star size={17} strokeWidth={1.9} fill={favorite ? "currentColor" : "none"} aria-hidden="true" />
        <span>仅收藏</span>
      </button>
    </div>
  );
}
