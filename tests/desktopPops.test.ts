import { describe, expect, it } from 'vitest';
// @ts-expect-error -- 맥 앱(Electron) 쪽 순수 모듈(.mjs)
import { fitToDisplays } from '../desktop/pops.mjs';

const primary = { id: 1, workArea: { x: 0, y: 25, width: 1440, height: 875 } };
const second = { id: 2, workArea: { x: 1440, y: 0, width: 1920, height: 1080 } };

describe('떠 있는 OS 창 자리', () => {
  it('저장한 자리가 모니터 안이면 그대로(다른 모니터 포함)', () => {
    expect(fitToDisplays({ x: 1600, y: 100, width: 700, height: 420 }, [primary, second], primary)).toEqual({ x: 1600, y: 100, width: 700, height: 420 });
    expect(fitToDisplays({ x: 200, y: 160, width: 700, height: 420 }, [primary], primary)).toEqual({ x: 200, y: 160, width: 700, height: 420 });
  });
  it('모니터를 뺐으면(자리가 어느 모니터에도 없음) 주 모니터 가운데로, 크기는 주 모니터에 맞춤', () => {
    expect(fitToDisplays({ x: 1600, y: 100, width: 700, height: 420 }, [primary], primary)).toEqual({ x: 370, y: 253, width: 700, height: 420 });
    expect(fitToDisplays({ x: 9000, y: 0, width: 3000, height: 2000 }, [primary], primary)).toEqual({ x: 0, y: 25, width: 1440, height: 875 });
  });
});
