import * as faceapi from '@vladmandic/face-api';

let modelsPromise = null;

export function loadFaceModels() {
  if (!modelsPromise) {
    modelsPromise = Promise.all([
      faceapi.nets.tinyFaceDetector.loadFromUri('/models'),
      faceapi.nets.faceLandmark68TinyNet.loadFromUri('/models'),
      faceapi.nets.faceRecognitionNet.loadFromUri('/models'),
    ]).catch((err) => {
      modelsPromise = null;
      throw new Error(`Failed to load local face models: ${err.message}`);
    });
  }
  return modelsPromise;
}

export async function extractFaceDescriptor(inputEl) {
  await loadFaceModels();
  const detection = await faceapi
    .detectSingleFace(
      inputEl,
      new faceapi.TinyFaceDetectorOptions({
        inputSize: 320,
        scoreThreshold: 0.45,
      })
    )
    .withFaceLandmarks(true)
    .withFaceDescriptor();

  if (!detection) {
    throw new Error(
      'No face detected. Ensure your face is centered, well-lit, and unobstructed.'
    );
  }

  return {
    descriptor: Array.from(detection.descriptor),
    score: Number(detection.detection.score.toFixed(3)),
    box: detection.detection.box,
  };
}
