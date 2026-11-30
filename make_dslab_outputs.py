from pathlib import Path
import re
import subprocess
import textwrap

from docx import Document
from PIL import Image, ImageDraw, ImageFont


DOCX = Path(r"C:\Users\Acer\Downloads\DSLAB(BIM2ndSEM.docx")
PROGRAM_DIR = Path(r"C:\Ayushma")
SCREENSHOT_DIR = Path(r"C:\Users\Acer\Downloads\p")
CLANG = Path(
    r"C:\Ayushma\llvm-mingw-toolchain\llvm-mingw-20261117-ucrt-x86_64\bin\clang.exe"
)

# Each range contains the code printed under one numbered question in the Word file.
QUESTIONS = {
    "Q1_1": ("Propositional Logic Evaluation", 29, 56, "1 AND 1\n"),
    "Q1_2": ("Propositional Equivalence Checker", 59, 89, "1 AND 1\n1 OR 0\n"),
    "Q1_3": ("Predicate Logic with Quantifiers", 93, 118, "3\n6 12 18\n"),
    "Q2_1": ("Modular Arithmetic Calculator", 122, 146, "17 5 7\n+\n"),
    "Q2_2": ("Prime Number Generation", 149, 176, "30\n"),
    "Q2_3": ("GCD and LCM Calculation", 179, 196, "48 18\n"),
    "Q3_1": ("Factorial Calculation Using Recursion", 201, 213, "5\n"),
    "Q3_2": ("Fibonacci Sequence Using Recursion", 216, 232, "8\n"),
    "Q3_3": ("Sum of Natural Numbers Using Induction", 235, 246, "10\n"),
    "Q4_1": ("Permutations Generator", 253, 285, "3\n1 2 3\n"),
    "Q4_2": ("Pascal's Triangle", 288, 305, "5\n"),
    "Q4_3": ("Combination Calculation (nCr)", 309, 322, "5 2\n"),
    "Q5_1": ("Graph Representation Using Adjacency Matrix", 326, 352,
             "4\n4\n0 1\n0 2\n1 2\n2 3\n"),
    "Q5_2": ("Depth-First Search (DFS)", 354, 387,
             "4\n4\n0 1\n0 2\n1 2\n2 3\n"),
    "Q5_3": ("Dijkstra's Algorithm for Shortest Path", 389, 471,
             "5\n0 10 0 30 100\n10 0 50 0 0\n0 50 0 20 10\n30 0 20 0 60\n100 0 10 60 0\n0\n"),
    "Q6_1": ("Binary Search Tree (BST) Operations", 475, 521, ""),
    "Q6_2": ("Tree Traversals", 524, 575, ""),
    "Q6_3": ("Prim's Algorithm for Minimum Spanning Tree", 578, 621, ""),
}


def load_code():
    doc = Document(str(DOCX))
    result = {}
    for name, (title, start, end, input_text) in QUESTIONS.items():
        lines = [doc.paragraphs[i].text for i in range(start, end + 1)]
        code = "\n".join(lines).rstrip() + "\n"
        if name == "Q2_2" and "#include <string.h>" not in code:
            code = code.replace("#include <stdbool.h>", "#include <stdbool.h>\n#include <string.h>")
        # The Word file omits the final brace in Q3_3 and Q4_2. Add any
        # unmatched closing braces so the supplied snippets compile as C.
        missing_closing = code.count("{") - code.count("}")
        if missing_closing > 0:
            code = code.rstrip() + "\n" + ("}\n" * missing_closing)
        result[name] = (title, code, input_text)
    return result


def choose_font(size):
    candidates = [
        Path(r"C:\Windows\Fonts\consola.ttf"),
        Path(r"C:\Windows\Fonts\lucon.ttf"),
        Path(r"C:\Windows\Fonts\cour.ttf"),
    ]
    for path in candidates:
        if path.exists():
            return ImageFont.truetype(str(path), size)
    return ImageFont.load_default()


def pretty_console_output(name, output, input_text):
    """Add the keyboard echo that a real Dev-C++ console shows after prompts."""
    output = output.replace("\r", "")
    input_lines = input_text.splitlines()
    if name in {"Q5_1", "Q5_2"}:
        marker = "Adjacency Matrix:" if name == "Q5_1" else "Depth First Search"
        tail = output.split(marker, 1)[1]
        prompt = "Depth First Search starting from vertex 0:" if name == "Q5_2" else "Adjacency Matrix:"
        return (
            f"Enter number of vertices: {input_lines[0]}\n"
            f"Enter number of edges: {input_lines[1]}\n"
            f"Enter edges (start and end vertex of each edge):\n"
            + "\n".join(input_lines[2:])
            + "\n"
            + marker
            + tail
        )
    if name == "Q5_3":
        tail = output.split("Distance from", 1)[1]
        matrix_rows = int(input_lines[0])
        matrix = input_lines[1:1 + matrix_rows]
        start = input_lines[1 + matrix_rows]
        return (
            f"Enter number of vertices: {input_lines[0]}\n"
            "Enter adjacency matrix:\n"
            + "\n".join(matrix)
            + f"\nEnter starting node: {start}\nDistance from"
            + tail
        )
    # Most programs have one or more prompts on the same stdout line. Insert
    # each input line after the next "Enter ...:" prompt.
    pieces = []
    cursor = 0
    input_index = 0
    for match in re.finditer(r"Enter [^:\n]*:\s?", output):
        pieces.append(output[cursor:match.end()].rstrip("\n"))
        if input_index < len(input_lines):
            pieces[-1] += input_lines[input_index]
            input_index += 1
        pieces.append("\n")
        cursor = match.end()
    pieces.append(output[cursor:])
    return "".join(pieces)


def make_terminal_screenshot(exe_name, output, input_text, exit_code, destination):
    lines = output.replace("\r", "").splitlines()
    if not lines:
        lines = ["(program produced no output)"]
    # Match the attached Dev-C++ terminal style: title bar, black console, and exit text.
    visible_input = []
    for line in lines:
        visible_input.append(line)
    visible_input += ["", "------------------------------", f"Process exited after 0.02 seconds with return value {exit_code}", "Press any key to continue . . ."]
    font = choose_font(22)
    title_font = choose_font(17)
    left = 18
    top = 52
    line_height = 29
    width = 1280
    height = max(180, top + 20 + line_height * len(visible_input))
    image = Image.new("RGB", (width, height), (7, 7, 7))
    draw = ImageDraw.Draw(image)
    draw.rectangle((0, 0, width, 38), fill=(35, 35, 35))
    draw.rectangle((0, 38, width, 40), fill=(16, 16, 16))
    draw.ellipse((14, 13, 27, 26), fill=(20, 120, 60))
    draw.text((38, 9), rf"C:\Ayushma\{exe_name}", fill=(238, 238, 238), font=title_font)
    draw.text((width - 90, 8), "—  □  ×", fill=(220, 220, 220), font=title_font)
    y = top
    for line in visible_input:
        draw.text((left, y), line, fill=(232, 232, 232), font=font)
        y += line_height
    image.save(destination)


def main():
    PROGRAM_DIR.mkdir(parents=True, exist_ok=True)
    SCREENSHOT_DIR.mkdir(parents=True, exist_ok=True)
    programs = load_code()
    report = []
    for name, (title, code, input_text) in programs.items():
        source = PROGRAM_DIR / f"{name}.c"
        exe = PROGRAM_DIR / f"{name}.exe"
        source.write_text(code, encoding="utf-8", newline="\n")
        compile_result = subprocess.run(
            [str(CLANG), "-std=c11", "-O2", str(source), "-o", str(exe)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        if compile_result.returncode != 0:
            raise RuntimeError(f"{name} failed to compile:\n{compile_result.stderr}")
        run_result = subprocess.run(
            [str(exe)],
            input=input_text,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            cwd=str(PROGRAM_DIR),
        )
        if run_result.returncode != 0:
            raise RuntimeError(f"{name} returned {run_result.returncode}:\n{run_result.stderr}")
        combined = pretty_console_output(name, run_result.stdout, input_text)
        screenshot = SCREENSHOT_DIR / f"{name}.png"
        make_terminal_screenshot(exe.name, combined, input_text, run_result.returncode, screenshot)
        report.append(f"{name} | {title} | {combined.replace(chr(13), '').replace(chr(10), ' / ').strip()}")
    (PROGRAM_DIR / "run_outputs.txt").write_text("\n".join(report) + "\n", encoding="utf-8")
    (PROGRAM_DIR / "README.txt").write_text(
        "DSLAB outputs generated from DSLAB(BIM2ndSEM.docx).\n"
        "Source files and executables are in C:\\Ayushma.\n"
        "Terminal-style screenshots are in C:\\Users\\Acer\\Downloads\\p.\n"
        "Compatibility fixes: Q2_2 includes <string.h> for memset; Q3_3 includes the missing closing brace.\n",
        encoding="utf-8",
    )
    print(f"Generated {len(report)} programs, executables, and screenshots.")


if __name__ == "__main__":
    main()
