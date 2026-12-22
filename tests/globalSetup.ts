import { useRunTemp } from '../server/tmpSweep.ts';

/** 모든 시험의 임시 폴더를 한 뿌리에 모으고 끝날 때 지운다(시험 파일마다 따로 지울 필요 없음) */
export default function setup(): () => void { return useRunTemp().done; }
