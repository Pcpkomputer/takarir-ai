#!/usr/bin/env python3
import argparse
import json
import math
import sys

import cv2
import numpy as np


def smooth_series(values, sigma=1.4):
    """Symmetric zero-phase Gaussian smoothing (removes sub-pixel jitter with zero lag)."""
    n = len(values)
    if n < 5 or sigma <= 0:
        return values
    radius = max(1, int(math.ceil(sigma * 2.5)))
    kernel = [math.exp(-0.5 * (k / sigma) ** 2) for k in range(-radius, radius + 1)]
    out = []
    for i in range(n):
        acc = 0.0
        wsum = 0.0
        for idx, k in enumerate(range(-radius, radius + 1)):
            j = max(0, min(n - 1, i + k))
            w = kernel[idx]
            acc += values[j] * w
            wsum += w
        out.append(acc / wsum if wsum > 0 else values[i])
    return out


def detect_features(gray, box_list, existing_pts=None):
    h, w = gray.shape[:2]
    mask = np.zeros((h, w), dtype=np.uint8)
    for item in box_list:
        poly = np.array(item['pts'], dtype=np.int32)
        if item.get('mode') == 'exclude':
            cv2.fillConvexPoly(mask, poly, 0)
        else:
            cv2.fillConvexPoly(mask, poly, 255)
    # Exclude neighborhood around existing stable points so we append instead of replacing
    if existing_pts is not None and len(existing_pts) > 0:
        for pt in existing_pts:
            px, py = int(round(float(pt[0][0]))), int(round(float(pt[0][1])))
            cv2.circle(mask, (px, py), 6, 0, -1)
    pts = cv2.goodFeaturesToTrack(
        gray,
        maxCorners=240,
        qualityLevel=0.006,
        minDistance=5,
        blockSize=7,
        mask=mask,
    )
    if pts is not None and len(pts) > 0:
        criteria = (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 20, 0.03)
        cv2.cornerSubPix(gray, pts, (5, 5), (-1, -1), criteria)
    return pts


def clamp_box(x, y, bw, bh, width, height):
    x0 = max(0.0, min(float(width - 4), float(x)))
    y0 = max(0.0, min(float(height - 4), float(y)))
    x1 = max(x0 + 4.0, min(float(width), float(x + bw)))
    y1 = max(y0 + 4.0, min(float(height), float(y + bh)))
    return [
        [x0, y0],
        [x1, y0],
        [x1, y1],
        [x0, y1],
    ]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--video', required=True)
    parser.add_argument('--start', type=float, required=True)
    parser.add_argument('--end', type=float, required=True)
    parser.add_argument('--box', default='', help='x,y,w,h in pixels or normalized 0..1 when --normalized is set')
    parser.add_argument('--boxes', default='', help='JSON array of {x,y,width,height,mode:"include"|"exclude"}')
    parser.add_argument('--normalized', action='store_true')
    args = parser.parse_args()

    cap = cv2.VideoCapture(args.video)
    if not cap.isOpened():
        print(json.dumps({'ok': False, 'error': 'Could not open video file'}), flush=True)
        sys.exit(1)

    fps = cap.get(cv2.CAP_PROP_FPS)
    if not fps or not math.isfinite(fps) or fps <= 1 or fps > 240:
        fps = 23.976

    width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    if width <= 0 or height <= 0:
        print(json.dumps({'ok': False, 'error': 'Invalid video dimensions'}), flush=True)
        sys.exit(1)

    box_list = []
    if args.boxes:
        raw_boxes = json.loads(args.boxes)
        for rb in raw_boxes:
            bx = float(rb.get('x', 0))
            by = float(rb.get('y', 0))
            bw = float(rb.get('width', 0))
            bh = float(rb.get('height', 0))
            if args.normalized:
                bx *= width
                by *= height
                bw *= width
                bh *= height
            mode = 'exclude' if rb.get('mode') == 'exclude' else 'include'
            box_list.append({
                'mode': mode,
                'pts': np.array(clamp_box(bx, by, bw, bh, width, height), dtype=np.float32),
            })
    elif args.box:
        parts = [float(p.strip()) for p in args.box.split(',')]
        if len(parts) != 4:
            print(json.dumps({'ok': False, 'error': 'Box must be x,y,w,h'}), flush=True)
            sys.exit(1)
        bx, by, bw, bh = parts
        if args.normalized:
            bx *= width
            by *= height
            bw *= width
            bh *= height
        box_list.append({
            'mode': 'include',
            'pts': np.array(clamp_box(bx, by, bw, bh, width, height), dtype=np.float32),
        })

    include_boxes = [b for b in box_list if b['mode'] != 'exclude']
    if not include_boxes:
        print(json.dumps({'ok': False, 'error': 'Provide at least one include tracking box'}), flush=True)
        sys.exit(1)

    center = np.mean(np.vstack([b['pts'] for b in include_boxes]), axis=0)

    start_sec = max(0.0, float(args.start))
    end_sec = max(start_sec + 1.0 / fps, float(args.end))

    # Seek slightly before start_sec using frame position for clean frame stepping
    cap.set(cv2.CAP_PROP_POS_MSEC, start_sec * 1000.0)
    ok, first_frame = cap.read()
    if not ok or first_frame is None:
        print(json.dumps({'ok': False, 'error': f'Could not read frame at {start_sec:.3f}s'}), flush=True)
        sys.exit(1)

    prev_gray = cv2.cvtColor(first_frame, cv2.COLOR_BGR2GRAY)
    prev_pts = detect_features(prev_gray, box_list)

    if prev_pts is None or len(prev_pts) < 4:
        # Fallback: place an evenly spaced grid inside the first include box so low-texture areas still track
        bp = include_boxes[0]['pts']
        xs = np.linspace(bp[0][0] + 2, bp[2][0] - 2, 5)
        ys = np.linspace(bp[0][1] + 2, bp[2][1] - 2, 5)
        grid = np.array([[[x, y]] for x in xs for y in ys], dtype=np.float32)
        prev_pts = grid

    lk_params = dict(
        winSize=(31, 31),
        maxLevel=4,
        criteria=(cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 40, 0.005),
    )

    cum_scale = 1.0
    cum_rot_deg = 0.0

    results = [
        {
            'frame': 0,
            'timeSec': round(start_sec, 4),
            'x': round(float(center[0]), 2),
            'y': round(float(center[1]), 2),
            'scaleX': 100.0,
            'scaleY': 100.0,
            'rotation': 0.0,
            'confidence': 1.0,
        }
    ]

    max_frames = max(2, int(round((end_sec - start_sec) * fps)) + 1)
    max_frames = min(max_frames, 1200)  # Safety cap (~50s @ 24fps)

    frame_idx = 0
    while frame_idx < max_frames - 1:
        ok, frame = cap.read()
        if not ok or frame is None:
            break
        frame_idx += 1
        curr_gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)

        if prev_pts is None or len(prev_pts) < 12:
            fresh = detect_features(curr_gray, box_list)
            if fresh is not None and len(fresh) >= 4:
                prev_pts = fresh

        if prev_pts is not None and len(prev_pts) >= 4:
            # Forward optical flow
            next_pts, st_fwd, _ = cv2.calcOpticalFlowPyrLK(prev_gray, curr_gray, prev_pts, None, **lk_params)
            # Backward optical flow consistency check (filters out bad anime line drifts)
            back_pts, st_bwd, _ = cv2.calcOpticalFlowPyrLK(curr_gray, prev_gray, next_pts, None, **lk_params)

            fb_err = np.linalg.norm(prev_pts - back_pts, axis=2).reshape(-1)
            valid = (st_fwd.reshape(-1) == 1) & (st_bwd.reshape(-1) == 1) & (fb_err < 1.0)

            good_prev = prev_pts[valid]
            good_next = next_pts[valid]

            confidence = float(np.sum(valid)) / max(1.0, float(len(prev_pts)))

            if len(good_prev) >= 3:
                M, inliers = cv2.estimateAffinePartial2D(
                    good_prev,
                    good_next,
                    method=cv2.RANSAC,
                    ransacReprojThreshold=1.5,
                    maxIters=2000,
                    confidence=0.995,
                    refineIters=20,
                )
                if M is not None:
                    # Apply transform to all include/exclude boxes and recompute anchor center
                    ones = np.ones((4, 1), dtype=np.float32)
                    for item in box_list:
                        box_h = np.hstack([item['pts'], ones])
                        item['pts'] = (M @ box_h.T).T.astype(np.float32)
                    inc_pts = [b['pts'] for b in box_list if b['mode'] != 'exclude']
                    center = np.mean(np.vstack(inc_pts), axis=0)

                    step_scale = math.hypot(float(M[0, 0]), float(M[1, 0]))
                    if 0.85 <= step_scale <= 1.15:
                        cum_scale *= step_scale
                    step_rot = math.degrees(math.atan2(float(M[1, 0]), float(M[0, 0])))
                    if abs(step_rot) <= 25.0:
                        cum_rot_deg += step_rot

                    if inliers is not None:
                        inlier_mask = inliers.reshape(-1) == 1
                        if np.sum(inlier_mask) >= 4:
                            prev_pts = good_next[inlier_mask].reshape(-1, 1, 2)
                        else:
                            prev_pts = good_next.reshape(-1, 1, 2)
                    else:
                        prev_pts = good_next.reshape(-1, 1, 2)
                else:
                    prev_pts = None
            else:
                prev_pts = None
                confidence = 0.0
        else:
            confidence = 0.0

        # Append fresh feature points without discarding stable inliers (prevents re-seed jumps)
        if prev_pts is None or len(prev_pts) < 45:
            fresh = detect_features(curr_gray, box_list, prev_pts)
            if fresh is not None and len(fresh) >= 4:
                if prev_pts is not None and len(prev_pts) > 0:
                    prev_pts = np.vstack([prev_pts, fresh])
                else:
                    prev_pts = fresh

        cur_time = start_sec + frame_idx / fps
        results.append(
            {
                'frame': frame_idx,
                'timeSec': round(cur_time, 4),
                'x': round(float(center[0]), 2),
                'y': round(float(center[1]), 2),
                'scaleX': round(cum_scale * 100.0, 2),
                'scaleY': round(cum_scale * 100.0, 2),
                'rotation': round(-cum_rot_deg, 2),  # ASS \frz is counter-clockwise
                'confidence': round(confidence, 2),
            }
        )
        prev_gray = curr_gray

    cap.release()

    # Apply zero-phase Gaussian smoothing so frame-to-frame micro-jitter vanishes with zero lag
    if len(results) >= 5:
        xs = smooth_series([r['x'] for r in results], sigma=1.4)
        ys = smooth_series([r['y'] for r in results], sigma=1.4)
        sxs = smooth_series([r['scaleX'] for r in results], sigma=1.8)
        sys_ = smooth_series([r['scaleY'] for r in results], sigma=1.8)
        rots = smooth_series([r['rotation'] for r in results], sigma=1.8)
        for i, r in enumerate(results):
            r['x'] = round(xs[i], 2)
            r['y'] = round(ys[i], 2)
            r['scaleX'] = round(sxs[i], 2)
            r['scaleY'] = round(sys_[i], 2)
            r['rotation'] = round(rots[i], 2)

    print(
        json.dumps(
            {
                'ok': True,
                'engine': 'opencv',
                'fps': round(float(fps), 4),
                'width': width,
                'height': height,
                'frameCount': len(results),
                'frames': results,
            }
        ),
        flush=True,
    )


if __name__ == '__main__':
    main()
