import { gesture } from './gestures.js'
import { FilesetResolver, HandLandmarker } from '@mediapipe/tasks-vision'

export async function openHand(canvas, directory) {
  const files = await FilesetResolver.forVisionTasks(directory)
  const detector = await HandLandmarker.createFromOptions(files, {
    // Supplying a canvas also bypasses MediaPipe's UA-based document fallback.
    canvas,
    baseOptions: { modelAssetPath: directory + '/hand_landmarker.task', delegate: 'CPU' },
    runningMode: 'VIDEO',
    numHands: 1,
    minHandDetectionConfidence: 0.52,
    minTrackingConfidence: 0.5,
  })
  return {
    detect(image, time) {
      const points = detector.detectForVideo(image, time).landmarks[0]
      // Only send the two screen points and the sign, never the skeleton.
      const palm = (axis) => [0, 5, 9, 13, 17].reduce((sum, i) => sum + points[i][axis], 0) / 5
      return points
        ? {
            x: points[8].x,
            y: points[8].y,
            palm: { x: palm('x'), y: palm('y') },
            sign: gesture(points, image.width, image.height),
          }
        : null
    },
    close() {
      detector.close()
    },
  }
}
