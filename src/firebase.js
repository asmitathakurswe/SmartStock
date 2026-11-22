// For Firebase JS SDK v7.20.0 and later, measurementId is optional
import { initializeApp } from "firebase/app";
import { getAuth } from "firebase/auth";

const firebaseConfig = {
  apiKey: "AIzaSyDCU_HITOsbkLwI-983BIqcdM_4ghr4P_k",
  authDomain: "smartstock-7c124.firebaseapp.com",
  projectId: "smartstock-7c124",
  storageBucket: "smartstock-7c124.firebasestorage.app",
  messagingSenderId: "965050047889",
  appId: "1:965050047889:web:327636095288533a990e30",
  measurementId: "G-ZPSMNVXB5K"
};

const app = initializeApp(firebaseConfig);

export const auth = getAuth(app);